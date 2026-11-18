import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type {
  AdapterContext,
  CommandRequest,
  ComputerFileEntry,
  ComputerRef,
  PortableFile,
  ProcessEvent,
  WorkspaceDirectoryRequest,
} from "@rakazo/adapter-kit";
import { DesktopSandboxProvider } from "./desktop-sandbox.js";
import type {
  HostComputerEnvironment,
  HostComputerFrame,
  HostComputerRequest,
} from "./host-computer-protocol.js";
import {
  HOST_COMPUTER_MAX_FILE_BYTES,
  hostComputerDeadlineMs,
  hostComputerRequest,
} from "./host-computer-protocol.js";
import type { HostScreen } from "./host-screen.js";
import { HostScreenError } from "./host-screen.js";

/** Where one request's frames go. A write may wait for the transport to drain. */
export interface HostComputerSink {
  /** Called once the request is accepted, before the first frame. */
  open(): void;
  write(frame: HostComputerFrame<unknown>): void | Promise<void>;
}

export type HostComputerOutcome = "invalid" | "disabled" | "busy" | "finished";

export interface HostComputerCall {
  readonly signal: AbortSignal;
  abort(): void;
  /** Validates and runs one request. Nothing is written after the call is aborted. */
  run(input: unknown, sink: HostComputerSink): Promise<HostComputerOutcome>;
  /** Releases the slot. Always call it, even when `run` was never reached. */
  end(): void;
}

/** A failure whose message is safe to send and tells the bot what to fix on this device. */
export class HostComputerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostComputerError";
  }
}

/** Where one target's workspaces live and its commands run on this device. */
export interface HostComputerProvider {
  /** The reference for a workspace key. Never built from a caller's providerRef or path. */
  ref(key: string): ComputerRef | Promise<ComputerRef>;
  environment(): Promise<HostComputerEnvironment>;
  provision(
    request: { botId: string; homePath: string },
    context: AdapterContext,
  ): Promise<ComputerRef>;
  isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean>;
  prepare(computer: ComputerRef, context: AdapterContext): Promise<void>;
  execute(
    computer: ComputerRef,
    command: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent>;
  workspaceDirectories(
    computer: ComputerRef,
    request: WorkspaceDirectoryRequest,
    context: AdapterContext,
  ): Promise<string[]>;
  cancelRunWork(
    computer: ComputerRef,
    computerId: string,
    runId: string,
    context: AdapterContext,
  ): Promise<void>;
  listFiles(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]>;
  readFile(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options: { maxBytes: number },
  ): Promise<Uint8Array>;
  writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext): Promise<void>;
  exportWorkspace(computer: ComputerRef, context: AdapterContext): AsyncIterable<PortableFile>;
  snapshot(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<{ id: string; createdAt: string }>;
  stop(computer: ComputerRef, context: AdapterContext): Promise<void>;
  destroy(computer: ComputerRef, context: AdapterContext): Promise<void>;
  /** Stops every command, for revoked consent and shutdown. */
  cancelAllCommands(): void;
}

/** Workspaces in the app's data folder; commands run natively as this OS user. */
class NativeHostComputer extends DesktopSandboxProvider implements HostComputerProvider {
  constructor(private readonly workspaces: string) {
    super({ root: workspaces, hostRoots: [homedir()], maxFileBytes: HOST_COMPUTER_MAX_FILE_BYTES });
  }
  ref(key: string): ComputerRef {
    return {
      id: `desktop-${key}`,
      botId: key,
      kind: "desktop",
      providerRef: path.join(this.workspaces, "desktop-computers", key),
    };
  }
}

/**
 * Runs host computer requests from any transport: the local HTTP listener and the outbound
 * device socket share validation, limits, cancellation, and error sanitizing.
 */
export function createHostComputerRunner(options: {
  root: string;
  screen?: HostScreen;
  /** Runs bots' own computers (requests with target "computer"); native by default. */
  computer?: HostComputerProvider;
}) {
  let enabled = false;
  const active = new Map<
    AbortController,
    { scope: string; runId?: string; method: string } | undefined
  >();
  const native = new NativeHostComputer(options.root);
  const providers = { user: native, computer: options.computer ?? native };

  // A bot's computer and the user's computer tools never share a workspace or a stop.
  function scope(input: HostComputerRequest) {
    return `${input.target ?? "user"}:${input.botId}`;
  }

  function screen() {
    if (!options.screen)
      throw new HostScreenError("Screen control is not available on this computer.");
    return options.screen;
  }

  async function* dispatch(
    input: HostComputerRequest,
    context: AdapterContext,
  ): AsyncIterable<unknown> {
    const provider = input.target === "computer" ? providers.computer : providers.user;
    // Reconstruct only our own workspace path. Never trust a caller's providerRef or filesystem root.
    const computer = await provider.ref(
      createHash("sha256")
        .update(input.target === "computer" ? `computer:${input.botId}` : input.botId)
        .digest("hex"),
    );
    const owner = { botId: input.botId, signal: context.signal };
    if (input.target === "computer" && input.method.startsWith("screen"))
      throw new HostScreenError("Screen control is not available on this computer.");
    switch (input.method) {
      case "screenObserve":
        yield await screen().observe(owner, input.app, { query: input.query });
        break;
      case "screenAct":
        yield await screen().act(owner, input.app, input.actions);
        break;
      case "environment":
        yield await provider.environment();
        break;
      case "provision": {
        const result = await provider.provision({ botId: computer.botId, homePath: "" }, context);
        yield { ...result, botId: input.botId, providerRef: `host:${computer.botId}` };
        break;
      }
      case "isRunning":
        yield await provider.isRunning(computer, context);
        break;
      case "prepare":
        await provider.prepare(computer, context);
        yield null;
        break;
      case "execute":
        if (!(await provider.isRunning(computer, context)))
          throw new Error("Local computer stopped");
        yield* provider.execute(computer, input.command, context);
        break;
      case "workspaceDirectories":
        yield await provider.workspaceDirectories(computer, input.directories, context);
        break;
      case "cancelRunWork":
        await provider.cancelRunWork(computer, computer.id, input.targetRunId, context);
        for (const [controller, work] of active) {
          if (
            work?.method === "execute" &&
            work.scope === scope(input) &&
            work.runId === input.targetRunId
          )
            controller.abort();
        }
        yield null;
        break;
      case "listFiles":
        yield await provider.listFiles(computer, input.path, context);
        break;
      case "readFile":
        yield Buffer.from(
          await provider.readFile(computer, input.path, context, {
            maxBytes: input.maxBytes ?? HOST_COMPUTER_MAX_FILE_BYTES,
          }),
        ).toString("base64");
        break;
      case "writeFile":
        await provider.writeFile(
          computer,
          { ...input.file, content: Buffer.from(input.file.content, "base64") },
          context,
        );
        yield null;
        break;
      case "exportWorkspace":
        for await (const file of provider.exportWorkspace(computer, context)) {
          if (file.content.byteLength > HOST_COMPUTER_MAX_FILE_BYTES)
            throw new Error(`computer file exceeds ${HOST_COMPUTER_MAX_FILE_BYTES} bytes`);
          yield { ...file, content: Buffer.from(file.content).toString("base64") };
        }
        break;
      case "snapshot":
        yield await provider.snapshot(computer, context);
        break;
      case "stop":
      case "destroy":
        for (const [controller, work] of active) {
          if (work?.scope === scope(input) && controller.signal !== context.signal)
            controller.abort();
        }
        if (input.method === "destroy") await provider.destroy(computer, context);
        else await provider.stop(computer, context);
        yield null;
        break;
    }
  }

  function abortAll() {
    for (const controller of active.keys()) controller.abort();
    native.cancelAllCommands();
    providers.computer.cancelAllCommands();
  }

  return {
    isEnabled: () => enabled,
    setEnabled(value: boolean) {
      enabled = value;
      if (!value) abortAll();
    },
    close() {
      enabled = false;
      abortAll();
    },
    /** Reserves a slot before the request body arrives, or null when execution capacity is full. */
    begin(): HostComputerCall | null {
      // Keep four bounded slots for cancellation and shutdown when commands fill execution capacity.
      if (active.size >= 20) return null;
      const controller = new AbortController();
      active.set(controller, undefined);
      const signal = controller.signal;
      const abort = () => controller.abort();
      return {
        signal,
        abort,
        end: () => active.delete(controller),
        async run(input, sink) {
          const parsed = hostComputerRequest.safeParse(input);
          if (!parsed.success) return "invalid";
          if (!enabled || signal.aborted) return "disabled";
          const lifecycle =
            parsed.data.method === "cancelRunWork" ||
            parsed.data.method === "stop" ||
            parsed.data.method === "destroy";
          if (!lifecycle && active.size > 16) return "busy";
          active.set(controller, {
            scope: scope(parsed.data),
            runId: parsed.data.runId,
            method: parsed.data.method,
          });
          const deadline = setTimeout(abort, hostComputerDeadlineMs(parsed.data));
          deadline.unref();
          sink.open();
          // Quiet commands must keep clients and intermediaries from timing out between frames.
          const heartbeat = setInterval(() => {
            if (!signal.aborted) void Promise.resolve(sink.write({ heartbeat: true })).catch(abort);
          }, 30_000);
          heartbeat.unref();
          try {
            const context: AdapterContext = {
              operationId: "desktop-host",
              traceId: "desktop-host",
              spaceId: "local",
              userId: "local",
              runId: parsed.data.runId,
              signal,
            };
            for await (const value of dispatch(parsed.data, context)) {
              if (signal.aborted) break;
              await sink.write({ value });
            }
            if (!signal.aborted) await sink.write({ done: true });
          } catch (error) {
            if (!signal.aborted)
              await Promise.resolve(sink.write({ error: hostComputerErrorMessage(error) })).catch(
                () => undefined,
              );
          } finally {
            clearTimeout(deadline);
            clearInterval(heartbeat);
          }
          return "finished";
        },
      };
    },
  };
}

/** Only messages that reveal nothing beyond the caller's own request leave this computer. */
function hostComputerErrorMessage(error: unknown) {
  if (error instanceof HostScreenError || error instanceof HostComputerError) return error.message;
  if (
    error instanceof Error &&
    (error.message === "Path escapes the computer workspace" ||
      /^computer file exceeds \d+ bytes$/.test(error.message))
  ) {
    return error.message;
  }
  if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
    return "computer file not found";
  return "Local computer operation failed";
}
