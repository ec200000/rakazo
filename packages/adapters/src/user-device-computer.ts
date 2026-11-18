import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerInput,
  ComputerRef,
  ControlLeaseRef,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  TerminalRequest,
  WorkspaceDirectoryRequest,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { cancelComputerRunWork, probeBackgroundWork, providerKeepsHome } from "./computer-idle.js";
import { manageComputerWorkspaceDirectories } from "./computer-workspace.js";
import { refreshComputerProvider } from "./configured-sandbox.js";
import type { HostComputerRequest } from "./host-computer-protocol.js";
import type { HostComputerTransport } from "./host-computer-sandbox.js";
import { HostComputerSandbox } from "./host-computer-sandbox.js";
import { UserDeviceOfflineError } from "./user-device-gateway.js";
import type { UserDeviceGateway } from "./user-device-protocol.js";
import { USER_DEVICE_NOT_ALLOWED_MESSAGE } from "./user-device-protocol.js";

/** Marks a computer kept on its owner's own device; the rest names it there. */
const DEVICE_REF_PREFIX = "device:";

export function isUserDeviceComputer(computer: Pick<ComputerRef, "kind" | "providerRef">) {
  return (
    computer.kind === "desktop" && Boolean(computer.providerRef?.startsWith(DEVICE_REF_PREFIX))
  );
}

/** Requests that only report on, save, or stop the computer; they run whoever asks. */
const LIFECYCLE_METHODS = new Set<HostComputerRequest["method"]>([
  "isRunning",
  "environment",
  "snapshot",
  "exportWorkspace",
  "cancelRunWork",
  "stop",
  "destroy",
]);

export class UserDeviceComputerRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserDeviceComputerRefusedError";
  }
}

type Db = Pick<PrismaClient, "computer" | "user" | "userDevice">;

/**
 * Carries a computer's requests to the device its owner chose for it, over that device's own
 * outbound connection. Only the owner's connected device is ever reached, and only the owner's
 * runs and requests may run commands or touch files there; another person in the Space is refused.
 * The first device that serves the computer keeps it, so its files stay on one PC.
 */
export function userDeviceComputerTransport(deps: {
  prisma: Db;
  devices: UserDeviceGateway;
}): HostComputerTransport {
  return async function* request(input, context) {
    const computer = await runAsSystem("find the device a computer runs on", () =>
      deps.prisma.computer.findUnique({
        where: { homeKey: input.botId },
        select: {
          id: true,
          userId: true,
          scope: true,
          onUserDevice: true,
          userDeviceId: true,
          updatedAt: true,
        },
      }),
    );
    if (!computer?.onUserDevice || computer.scope !== "dedicated")
      throw new UserDeviceComputerRefusedError("This computer no longer runs on a PC.");
    const owner = computer.userId;
    if (context.userId && context.userId !== owner && !LIFECYCLE_METHODS.has(input.method)) {
      const name = await ownerName(deps.prisma, owner);
      throw new UserDeviceComputerRefusedError(
        `This bot's computer is ${name}'s PC. Only ${name} can use it.`,
      );
    }
    let deviceId = computer.userDeviceId;
    if (deviceId) {
      const paired = await runAsSystem("check a computer's device", () =>
        deps.prisma.userDevice.findFirst({
          where: { id: deviceId!, userId: owner, revokedAt: null },
          select: { id: true },
        }),
      );
      // A removed PC no longer serves anything; the owner's connected one takes the computer.
      if (!paired) deviceId = null;
    }
    if (!deviceId) {
      const connected = await deps.devices.connected(owner);
      if (!connected) throw await offline(deps.prisma, owner);
      // Starts fence on updatedAt, so recording the device must leave it as it was; a start or
      // stop that moved it meanwhile wins, and a later request records the device instead.
      await runAsSystem("keep a computer on one device", () =>
        deps.prisma.computer.updateMany({
          where: {
            id: computer.id,
            userDeviceId: computer.userDeviceId,
            updatedAt: computer.updatedAt,
          },
          data: { userDeviceId: connected.deviceId, updatedAt: computer.updatedAt },
        }),
      );
      deviceId = connected.deviceId;
    }
    try {
      yield* deps.devices.request(
        owner,
        { ...input, runId: context.runId, target: "computer" },
        context.signal,
        deviceId,
      );
    } catch (error) {
      if (error instanceof UserDeviceOfflineError) throw await offline(deps.prisma, owner);
      // Connected, but its person turned off "Let bots use this computer".
      if (error instanceof Error && error.message === USER_DEVICE_NOT_ALLOWED_MESSAGE)
        throw new UserDeviceOfflineError(
          `Turn on “Let bots use this computer” in the Rakazo app on ${await ownerName(deps.prisma, owner)}'s PC to use this computer.`,
        );
      throw error;
    }
  };
}

async function ownerName(prisma: Db, userId: string) {
  const user = await runAsSystem("name a computer's owner", () =>
    prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
  );
  return user?.name?.trim() || "its owner";
}

async function offline(prisma: Db, userId: string) {
  return new UserDeviceOfflineError(
    `Open the Rakazo app on ${await ownerName(prisma, userId)}'s PC to use this computer.`,
  );
}

/** Whether a computer's owner keeps it on their own device, read for every start. */
export function computerOnUserDevice(prisma: Db) {
  return async (homeKey: string) => {
    const computer = await runAsSystem("read where a computer runs", () =>
      prisma.computer.findUnique({
        where: { homeKey },
        select: { onUserDevice: true, scope: true },
      }),
    );
    return Boolean(computer?.onUserDevice && computer.scope === "dedicated");
  };
}

/**
 * Sends the computers whose owners chose their own device there, and every other computer to the
 * deployment's providers. A computer whose choice changed reads as not running, so the next start
 * moves it; switching saves and stops it first.
 */
export class UserDeviceRoutedSandbox implements SandboxProvider {
  readonly pageBrowser?: SandboxProvider["pageBrowser"];
  readonly device: SandboxProvider;

  constructor(
    readonly wrapped: SandboxProvider,
    transport: HostComputerTransport,
    private readonly onDevice: (homeKey: string) => Promise<boolean>,
  ) {
    this.device = new HostComputerSandbox(transport);
    if (wrapped.pageBrowser) {
      this.pageBrowser = (computer, request, context) =>
        isUserDeviceComputer(computer)
          ? Promise.resolve({
              ok: false,
              uncertain: false,
              fallback: "computer_act",
              error: "Page browser is unavailable on this computer.",
            })
          : wrapped.pageBrowser!(computer, request, context);
    }
  }

  private route(computer: Pick<ComputerRef, "kind" | "providerRef">) {
    return isUserDeviceComputer(computer) ? this.device : this.wrapped;
  }

  refresh() {
    return refreshComputerProvider(this.wrapped);
  }

  describe() {
    return this.wrapped.describe();
  }

  ownsReference(computer: Pick<ComputerRef, "kind" | "providerRef">) {
    return isUserDeviceComputer(computer) || (this.wrapped.ownsReference?.(computer) ?? true);
  }

  async provisionKind(homeKey?: string): Promise<ComputerRef["kind"]> {
    if (homeKey && (await this.onDevice(homeKey))) return "desktop";
    return (
      (await this.wrapped.provisionKind?.(homeKey)) ??
      (this.wrapped.describe().id as ComputerRef["kind"])
    );
  }

  async provision(
    request: Parameters<SandboxProvider["provision"]>[0],
    context: AdapterContext,
  ): Promise<ComputerRef> {
    if (await this.onDevice(request.botId)) {
      const ref = await this.device.provision(request, context);
      return { ...ref, providerRef: `${DEVICE_REF_PREFIX}${request.botId}` };
    }
    const fromDevice =
      request.providerRef !== undefined &&
      isUserDeviceComputer({
        kind: request.providerKind ?? "none",
        providerRef: request.providerRef,
      });
    return this.wrapped.provision(
      fromDevice ? { ...request, providerRef: undefined, providerKind: undefined } : request,
      context,
    );
  }

  async isRunning(computer: ComputerRef, context: AdapterContext) {
    if ((await this.onDevice(computer.botId)) !== isUserDeviceComputer(computer)) return false;
    return (await this.route(computer).isRunning?.(computer, context)) ?? false;
  }

  async isStopped(computer: ComputerRef, context: AdapterContext) {
    return (await this.route(computer).isStopped?.(computer, context)) ?? false;
  }

  async hasMountedHome(computer: ComputerRef, context: AdapterContext) {
    return (await this.route(computer).hasMountedHome?.(computer, context)) ?? false;
  }

  environment(computer: ComputerRef, context: AdapterContext) {
    return this.route(computer).environment?.(computer, context) ?? Promise.resolve(undefined);
  }

  prepare(computer: ComputerRef, context: AdapterContext) {
    return this.route(computer).prepare(computer, context);
  }

  execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    return this.route(computer).execute(computer, request, context);
  }

  workspaceDirectories(
    computer: ComputerRef,
    request: WorkspaceDirectoryRequest,
    context: AdapterContext,
  ) {
    return manageComputerWorkspaceDirectories(this.route(computer), computer, request, context);
  }

  cancelRunWork(computer: ComputerRef, computerId: string, runId: string, context: AdapterContext) {
    return cancelComputerRunWork(this.route(computer), computer, computerId, runId, context);
  }

  async inspectBackgroundWork(computer: ComputerRef, markerId: string, context: AdapterContext) {
    const provider = this.route(computer);
    return provider.inspectBackgroundWork
      ? provider.inspectBackgroundWork(computer, markerId, context)
      : probeBackgroundWork(provider, computer, markerId, context);
  }

  connectScreen(computer: ComputerRef, request: ScreenRequest, context: AdapterContext) {
    return this.route(computer).connectScreen(computer, request, context);
  }

  connectTerminal(computer: ComputerRef, request: TerminalRequest, context: AdapterContext) {
    const provider = this.route(computer);
    if (!provider.connectTerminal)
      return Promise.reject(new Error("terminal is unavailable on this computer"));
    return provider.connectTerminal(computer, request, context);
  }

  async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ) {
    await this.route(computer).setScreenControl?.(computer, interactive, context, controlToken);
  }

  sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ) {
    return this.route(computer).sendInput(computer, input, lease, context);
  }

  observe(computer: ComputerRef, context: AdapterContext) {
    return this.route(computer).observe(computer, context);
  }

  act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    return this.route(computer).act(computer, request, context);
  }

  listFiles(computer: ComputerRef, path: string, context: AdapterContext) {
    return this.route(computer).listFiles(computer, path, context);
  }

  readFile(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    return this.route(computer).readFile(computer, path, context, options);
  }

  writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    return this.route(computer).writeFile(computer, file, context);
  }

  exportWorkspace(computer: ComputerRef, context: AdapterContext, limits?: WorkspaceExportLimits) {
    return this.route(computer).exportWorkspace(computer, context, limits);
  }

  importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    return this.route(computer).importWorkspace(computer, files, context);
  }

  snapshot(computer: ComputerRef, context: AdapterContext) {
    return this.route(computer).snapshot(computer, context);
  }

  billsWhileRunning(computer: Pick<ComputerRef, "kind"> & { providerRef?: string }) {
    if (isUserDeviceComputer({ kind: computer.kind, providerRef: computer.providerRef ?? "" }))
      return false;
    return this.wrapped.billsWhileRunning?.(computer) ?? false;
  }

  keepsHome(computer: ComputerRef) {
    return providerKeepsHome(this.route(computer), computer);
  }

  async keepAlive(computer: ComputerRef) {
    await this.route(computer).keepAlive?.(computer);
  }

  async releaseScreen(computer: ComputerRef, context: AdapterContext) {
    await this.route(computer).releaseScreen?.(computer, context);
  }

  stop(computer: ComputerRef, context: AdapterContext, options?: { discardUnsaved?: boolean }) {
    return this.route(computer).stop(computer, context, options);
  }

  destroy(computer: ComputerRef, context: AdapterContext) {
    return this.route(computer).destroy(computer, context);
  }
}
