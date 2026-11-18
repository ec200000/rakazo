import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ComputerRef, ProcessEvent, SandboxProvider } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import type { HostComputerFrame, HostComputerRequest } from "./host-computer-protocol.js";
import { createHostComputerRunner } from "./host-computer-runner.js";
import {
  computerOnUserDevice,
  isUserDeviceComputer,
  UserDeviceComputerRefusedError,
  UserDeviceRoutedSandbox,
  userDeviceComputerTransport,
} from "./user-device-computer.js";
import { UserDeviceOfflineError } from "./user-device-gateway.js";
import type { UserDeviceGateway } from "./user-device-protocol.js";
import { USER_DEVICE_NOT_ALLOWED_MESSAGE } from "./user-device-protocol.js";

const OWNER = "user-owner";
const context = (userId = OWNER, runId?: string) => ({
  operationId: "op",
  traceId: "op",
  spaceId: "space",
  userId,
  runId,
  signal: new AbortController().signal,
});

interface Row {
  id: string;
  homeKey: string;
  userId: string;
  scope: string;
  onUserDevice: boolean;
  userDeviceId: string | null;
  updatedAt?: Date;
}

function fakeDb(rows: Row[], revoked = new Set<string>()) {
  return {
    computer: {
      findUnique: vi.fn(
        async ({ where }: { where: { homeKey: string } }) =>
          rows.find((row) => row.homeKey === where.homeKey) ?? null,
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string; userDeviceId: string | null; updatedAt?: Date };
          data: { userDeviceId: string; updatedAt?: Date };
        }) => {
          const row = rows.find(
            (entry) =>
              entry.id === where.id &&
              entry.userDeviceId === where.userDeviceId &&
              entry.updatedAt === where.updatedAt,
          );
          // Recording the device must not move the fence starts compare.
          expect(data.updatedAt).toBe(where.updatedAt);
          if (row) row.userDeviceId = data.userDeviceId;
          return { count: row ? 1 : 0 };
        },
      ),
    },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === OWNER ? { name: "Dana" } : { name: "Lee" },
      ),
    },
    userDevice: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        where.userId === OWNER && !revoked.has(where.id) ? { id: where.id } : null,
      ),
    },
  };
}

/** The owner's devices, each running the real host computer runner on a temp folder. */
function fakeDevices(roots: Record<string, string>) {
  const online = new Set(Object.keys(roots));
  const declined = new Set<string>();
  const runners = Object.fromEntries(
    Object.entries(roots).map(([id, root]) => {
      const runner = createHostComputerRunner({ root });
      runner.setEnabled(true);
      return [id, runner];
    }),
  );
  const requests: { userId: string; deviceId?: string; request: HostComputerRequest }[] = [];
  const gateway: UserDeviceGateway = {
    async connected(userId) {
      const id = [...online].at(-1);
      return userId === OWNER && id ? { deviceId: id, name: id, platform: "linux" } : null;
    },
    async pairedSince() {
      return null;
    },
    async *request<T>(
      userId: string,
      request: HostComputerRequest,
      _signal: AbortSignal,
      deviceId?: string,
    ) {
      requests.push({ userId, deviceId, request });
      const runner = deviceId ? runners[deviceId] : undefined;
      if (userId !== OWNER || !deviceId || !online.has(deviceId) || !runner)
        throw new UserDeviceOfflineError();
      if (declined.has(deviceId)) throw new Error(USER_DEVICE_NOT_ALLOWED_MESSAGE);
      const frames: HostComputerFrame<unknown>[] = [];
      const call = runner.begin()!;
      try {
        await call.run(JSON.parse(JSON.stringify(request)), {
          open() {},
          write: (frame) => void frames.push(frame),
        });
      } finally {
        call.end();
      }
      for (const frame of frames) {
        if ("error" in frame) throw new Error(frame.error);
        if ("value" in frame) yield frame.value as T;
      }
    },
  };
  return {
    gateway,
    online,
    declined,
    requests,
    close: () => Object.values(runners).map((r) => r.close()),
  };
}

async function run(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  argv: string[],
  ctx = context(),
) {
  let stdout = "";
  let code: number | undefined;
  for await (const event of sandbox.execute(
    computer,
    { argv },
    ctx,
  ) as AsyncIterable<ProcessEvent>) {
    if (event.type === "stdout") stdout += event.data;
    if (event.type === "exit") code = event.code;
  }
  return { stdout, code };
}

describe("computers on their owner's device", () => {
  let dir: string;
  let rows: Row[];
  let pod: FakeSandboxProvider;
  let devices: ReturnType<typeof fakeDevices>;
  let sandbox: UserDeviceRoutedSandbox;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "rakazo-device-computer-"));
    rows = [
      {
        id: "c1",
        homeKey: "bot-1",
        userId: OWNER,
        scope: "dedicated",
        onUserDevice: true,
        userDeviceId: null,
      },
      {
        id: "c2",
        homeKey: "bot-2",
        userId: OWNER,
        scope: "dedicated",
        onUserDevice: false,
        userDeviceId: null,
      },
    ];
    pod = new FakeSandboxProvider();
    devices = fakeDevices({ laptop: path.join(dir, "laptop") });
    const db = fakeDb(rows);
    sandbox = new UserDeviceRoutedSandbox(
      pod,
      userDeviceComputerTransport({ prisma: db as never, devices: devices.gateway }),
      computerOnUserDevice(db as never),
    );
  });
  afterEach(async () => {
    devices.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("runs the owner's chosen computer on their device and every other one on the provider", async () => {
    expect(await sandbox.provisionKind("bot-1")).toBe("desktop");
    expect(await sandbox.provisionKind("bot-2")).toBe(pod.describe().id);
    const onDevice = await sandbox.provision({ botId: "bot-1", homePath: "/unused" }, context());
    expect(onDevice).toMatchObject({ kind: "desktop", providerRef: "device:bot-1" });
    expect(isUserDeviceComputer(onDevice)).toBe(true);
    const result = await run(sandbox, onDevice, [process.execPath, "-e", "console.log('on pc')"]);
    expect(result).toEqual({ stdout: "on pc\n", code: 0 });
    // Every request names the bot's own computer, on the device that first served it.
    expect(devices.requests.every((entry) => entry.request.target === "computer")).toBe(true);
    expect(rows[0]?.userDeviceId).toBe("laptop");

    const inPod = await sandbox.provision({ botId: "bot-2", homePath: "/unused" }, context());
    expect(isUserDeviceComputer(inPod)).toBe(false);
    expect(inPod.kind).toBe(pod.describe().id);
  });

  it("refuses another person's commands and files, but still lets anyone stop it", async () => {
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "/unused" }, context());
    const before = devices.requests.length;
    await expect(run(sandbox, computer, ["true"], context("someone-else"))).rejects.toThrow(
      "This bot's computer is Dana's PC. Only Dana can use it.",
    );
    await expect(
      sandbox.readFile(computer, "notes.txt", context("someone-else")),
    ).rejects.toBeInstanceOf(UserDeviceComputerRefusedError);
    expect(devices.requests.length).toBe(before);
    await sandbox.stop(computer, context("someone-else"));
    // Jobs without a person behind them, such as saving, act for the owner.
    expect(await sandbox.isRunning(computer, context(""))).toBe(false);
  });

  it("says whose PC to open when the device is offline", async () => {
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "/unused" }, context());
    devices.online.clear();
    await expect(run(sandbox, computer, ["true"])).rejects.toThrow(
      "Open the Rakazo app on Dana's PC to use this computer.",
    );
  });

  it("says where to turn access back on when the PC declines", async () => {
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "/unused" }, context());
    devices.declined.add("laptop");
    await expect(run(sandbox, computer, ["true"])).rejects.toThrow(
      "Turn on “Let bots use this computer” in the Rakazo app on Dana's PC",
    );
    // Moving the computer back treats a declining PC like an offline one.
    await expect(run(sandbox, computer, ["true"])).rejects.toBeInstanceOf(UserDeviceOfflineError);
  });

  it("refuses a computer whose owner moved it back to the provider", async () => {
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "/unused" }, context());
    rows[0]!.onUserDevice = false;
    // The next start moves it: the device reference no longer counts as running.
    expect(await sandbox.isRunning(computer, context())).toBe(false);
    await expect(run(sandbox, computer, ["true"])).rejects.toThrow("no longer runs on a PC");
    const moved = await sandbox.provision(
      { botId: "bot-1", homePath: "/unused", providerRef: "device:bot-1", providerKind: "desktop" },
      context(),
    );
    expect(isUserDeviceComputer(moved)).toBe(false);
  });

  it("stays on the first PC that served it while that PC is paired", async () => {
    devices.close();
    devices = fakeDevices({ laptop: path.join(dir, "laptop"), desktop: path.join(dir, "desktop") });
    const revoked = new Set<string>();
    const db = fakeDb(rows, revoked);
    rows[0]!.userDeviceId = "laptop";
    sandbox = new UserDeviceRoutedSandbox(
      pod,
      userDeviceComputerTransport({ prisma: db as never, devices: devices.gateway }),
      computerOnUserDevice(db as never),
    );
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "/unused" }, context());
    expect(devices.requests.at(-1)?.deviceId).toBe("laptop");
    devices.online.delete("laptop");
    await expect(run(sandbox, computer, ["true"])).rejects.toThrow("Open the Rakazo app");
    // Removing that PC from the account hands the computer to the one still connected.
    revoked.add("laptop");
    // There it has not started yet, so the next start provisions it (and restores its files).
    expect(await sandbox.isRunning(computer, context())).toBe(false);
    expect(rows[0]?.userDeviceId).toBe("desktop");
    const moved = await sandbox.provision({ botId: "bot-1", homePath: "/unused" }, context());
    expect(moved.fresh).toBe(true);
    expect((await run(sandbox, moved, [process.execPath, "-e", ""])).code).toBe(0);
  });
});
