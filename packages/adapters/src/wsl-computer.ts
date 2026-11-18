import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import type {
  AdapterContext,
  CommandRequest,
  ComputerRef,
  PortableFile,
  WorkspaceDirectoryRequest,
} from "@rakazo/adapter-kit";
import { shellQuote, workspacePath } from "./computer-support.js";
import type { RawExec, RawExecEvent } from "./exec-computer.js";
import { ExecComputer } from "./exec-computer.js";
import type { HostComputerProvider } from "./host-computer-runner.js";
import { HostComputerError } from "./host-computer-runner.js";

/** Names `wsl.exe -l` reports for distributions a person installed. */
const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Inside the distribution user's home, so the workspace stays on the Linux file system. */
const COMPUTERS_FOLDER = ".rakazo/computers";
const PID_LINE = /^rakazo-pid:(\d+)\n/;
const KILL_GRACE_SECONDS = 5;
const NOT_INSTALLED =
  "This PC has no Linux distribution with bash for bots. Install one with WSL (wsl --install), or pick an installed one in Rakazo's settings.";

export interface WslComputerOptions {
  /** `wsl.exe` on Windows; tests pass a stand-in that runs the shell directly. */
  command?: string;
  /** The distribution to run in, read for every command; null for the default one. */
  distro: () => string | null;
}

/** The distribution arguments, refusing a name that could be read as another option. */
function distroArgs(distro: string | null): string[] {
  if (distro === null) return [];
  if (!DISTRO_NAME.test(distro)) throw new HostComputerError("Invalid Linux distribution name");
  return ["-d", distro];
}

function wslProcess(command: string, distro: string | null): ChildProcessWithoutNullStreams {
  // Arguments are fixed tokens: everything the command needs goes over stdin, so nothing depends
  // on how wsl.exe splits a Windows command line.
  // bash reads a script on stdin a byte at a time, so the command gets the rest of the stream;
  // dash, Ubuntu's /bin/sh, reads ahead and would swallow it.
  return spawn(command, [...distroArgs(distro), "--exec", "/bin/bash"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // Newer wsl.exe versions print their own messages as UTF-8 instead of UTF-16.
    env: { ...process.env, WSL_UTF8: "1" },
  });
}

/**
 * Runs an argv in the distribution: bash reads one line from stdin that reports its pid and
 * execs the argv, which then reads the rest of stdin. The pid leads the process group `timeout`
 * makes, so aborting kills the whole command inside Linux, not just the Windows-side client.
 */
export function wslRawExec(options: WslComputerOptions, live: Set<() => void>): RawExec {
  const command = options.command ?? "wsl.exe";
  return async function* execute(_computer, argv, signal, timeoutMs, stdin?: Readable) {
    signal.throwIfAborted();
    const distro = options.distro();
    const child = wslProcess(command, distro);
    const queue: RawExecEvent[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let failure: unknown;
    let pid: number | undefined;
    let pidBuffer: Buffer | undefined = Buffer.alloc(0);
    const notify = () => {
      wake?.();
      wake = undefined;
    };
    const finish = (code: number, message?: string) => {
      if (done) return;
      if (message) queue.push({ type: "stderr", data: Buffer.from(message) });
      queue.push({ type: "exit", code });
      done = true;
      notify();
    };
    const kill = () => {
      if (pid !== undefined) killGroup(command, distro, pid);
      child.kill();
    };
    const abort = () => {
      kill();
      finish(130, "command aborted\n");
    };
    const timer = setTimeout(() => {
      kill();
      finish(124, `command timed out after ${timeoutMs} ms\n`);
    }, timeoutMs + 10_000);
    signal.addEventListener("abort", abort, { once: true });
    live.add(abort);
    child.stdout.on("data", (data: Buffer) => {
      if (done) return;
      queue.push({ type: "stdout", data });
      notify();
    });
    child.stderr.on("data", (data: Buffer) => {
      if (done) return;
      if (pidBuffer) {
        // The first stderr line is the script's own pid report, never the command's output.
        pidBuffer = Buffer.concat([pidBuffer, data]);
        const match = PID_LINE.exec(pidBuffer.toString("latin1"));
        if (!match) {
          if (pidBuffer.byteLength < 64 && !pidBuffer.includes(0x0a)) return;
          data = pidBuffer;
        } else {
          pid = Number(match[1]);
          data = pidBuffer.subarray(match[0].length);
        }
        pidBuffer = undefined;
        if (!data.byteLength) return;
      }
      queue.push({ type: "stderr", data });
      notify();
    });
    child.on("error", (error) => {
      if (done) return;
      failure =
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new HostComputerError(NOT_INSTALLED)
          : error;
      done = true;
      notify();
    });
    child.on("close", (code) => finish(code ?? 1));
    child.stdin.on("error", () => {
      /* The command exited without reading all of its input. */
    });
    stdin?.on("error", (error) => {
      failure = error;
      kill();
      done = true;
      notify();
    });
    child.stdin.write(
      `printf 'rakazo-pid:%s\\n' "$$" >&2; exec ${argv.map(shellQuote).join(" ")}\n`,
    );
    if (stdin) stdin.pipe(child.stdin);
    else child.stdin.end();
    try {
      while (true) {
        const event = queue.shift();
        if (event) {
          yield event;
          if (event.type === "exit") return;
          continue;
        }
        if (failure) throw failure;
        if (done) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      live.delete(abort);
      if (!done) abort();
      stdin?.unpipe(child.stdin);
    }
  };
}

/** Best effort: TERM the command's process group, then KILL whatever is left after a grace. */
function killGroup(command: string, distro: string | null, pid: number) {
  const script = [
    `kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null || exit 0`,
    `i=0; while [ $i -lt ${KILL_GRACE_SECONDS} ]; do kill -0 -- -${pid} 2>/dev/null || kill -0 ${pid} 2>/dev/null || exit 0; sleep 1; i=$((i+1)); done`,
    `kill -KILL -- -${pid} 2>/dev/null || kill -KILL ${pid} 2>/dev/null`,
  ].join("\n");
  try {
    const killer = wslProcess(command, distro);
    killer.on("error", () => undefined);
    killer.stdin.on("error", () => undefined);
    killer.stdout.resume();
    killer.stderr.resume();
    killer.stdin.end(`${script}\n`);
  } catch {
    /* The client process is killed regardless. */
  }
}

/** Distributions `wsl.exe -l -q` lists, which older versions print in UTF-16. */
export function parseWslDistros(output: Buffer): string[] {
  const text = (output.includes(0) ? output.toString("utf16le") : output.toString("utf8")).replace(
    /^﻿/,
    "",
  );
  return [
    ...new Set(
      text
        .split(/\r?\n/)
        .map((line) => line.replaceAll("\0", "").trim())
        // Container engines install helper distributions nobody runs commands in.
        .filter((name) => DISTRO_NAME.test(name) && !name.startsWith("docker-desktop")),
    ),
  ];
}

export async function listWslDistros(command = "wsl.exe"): Promise<string[]> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, ["-l", "-q"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, WSL_UTF8: "1" },
      });
    } catch {
      resolve([]);
      return;
    }
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), 10_000);
    child.stdin.end();
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.resume();
    child.on("error", () => resolve([]));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? parseWslDistros(Buffer.concat(chunks)) : []);
    });
  });
}

/**
 * A bot's computer inside a WSL distribution on the PC that runs the desktop app. Commands,
 * files and workspace transfer all run through `wsl.exe`, as the distribution's default user, in
 * a workspace under that user's home.
 */
export class WslComputer implements HostComputerProvider {
  private readonly live = new Set<() => void>();
  private readonly homes = new Map<string, Promise<string>>();
  private readonly exec: RawExec;
  private readonly shell: ExecComputer;

  constructor(private readonly options: WslComputerOptions) {
    this.exec = wslRawExec(options, this.live);
    this.shell = new ExecComputer(this.exec, "Linux", {
      workspace: (computer) => computer.providerRef,
      // The person's own caches stay where their tools keep them.
      environment: {},
    });
  }

  async ref(key: string): Promise<ComputerRef> {
    const home = await this.home();
    return {
      id: `desktop-${key}`,
      botId: key,
      kind: "desktop",
      providerRef: `${home}/${COMPUTERS_FOLDER}/${key}`,
    };
  }

  async environment() {
    return { platform: "linux", home: await this.home(), shell: "/bin/bash" };
  }

  async provision(request: { botId: string }, context: AdapterContext): Promise<ComputerRef> {
    const computer = await this.ref(request.botId);
    const result = await this.script(
      [
        'for tool in bash timeout tar find stat mktemp; do command -v "$tool" >/dev/null 2>&1 || { echo "missing:$tool"; exit 0; }; done',
        'if [ -d "$1" ]; then echo existing; else mkdir -p -- "$1" && echo fresh; fi',
        'rm -f -- "$1.stopped"',
      ],
      [computer.providerRef],
      context,
    );
    const missing = /^missing:(\S+)/.exec(result.stdout);
    if (missing)
      throw new HostComputerError(
        `The Linux distribution for bots has no ${missing[1]}. Install it there, or pick another distribution in Rakazo's settings.`,
      );
    if (result.code !== 0 || !/^(existing|fresh)/.test(result.stdout))
      throw new HostComputerError("Could not create the computer's folder in Linux");
    return { ...computer, fresh: result.stdout.startsWith("fresh") };
  }

  async isRunning(computer: ComputerRef, context: AdapterContext) {
    const result = await this.script(
      ['[ -d "$1" ] && [ ! -e "$1.stopped" ] && echo running || echo stopped'],
      [computer.providerRef],
      context,
    );
    if (result.code !== 0) throw new HostComputerError("Could not reach Linux on this PC");
    return result.stdout.startsWith("running");
  }

  async prepare(_computer: ComputerRef, _context: AdapterContext) {}

  execute(computer: ComputerRef, command: CommandRequest, context: AdapterContext) {
    return this.shell.execute(computer, command, context);
  }

  async workspaceDirectories(
    computer: ComputerRef,
    request: WorkspaceDirectoryRequest,
    context: AdapterContext,
  ): Promise<string[]> {
    const root = computer.providerRef;
    if (request.action === "ensure") {
      if (!request.paths.length) return [];
      const result = await this.script(
        ['mkdir -p -- "$@"'],
        request.paths.map((directory) => workspacePath(root, directory)),
        context,
      );
      if (result.code !== 0) throw new Error(result.stderr || "could not create folders");
      return [];
    }
    if (request.action === "list") {
      const result = await this.script(
        [
          'cd -- "$1" || exit 1',
          "for parent in bots .browser-profiles; do",
          '  [ -d "$parent" ] && [ ! -L "$parent" ] || continue',
          '  for name in "$parent"/* "$parent"/.[!.]* "$parent"/..?*; do',
          '    [ -e "$name" ] || [ -L "$name" ] || continue',
          "    printf '%s\\0' \"$name\"",
          "  done",
          "done",
        ],
        [root],
        context,
      );
      if (result.code !== 0) throw new Error(result.stderr || "could not list folders");
      return result.stdout.split("\0").filter(Boolean);
    }
    const pattern = request.parent === "bots" ? /^[A-Za-z0-9_-]+$/ : /^chromium-bot-[0-9a-f]{32}$/;
    const names = request.names.filter((name) => pattern.test(name));
    if (names.length) {
      const result = await this.script(
        [
          'parent="$1"; shift',
          '[ -e "$parent" ] || exit 0',
          '[ -d "$parent" ] && [ ! -L "$parent" ] || exit 3',
          'for name in "$@"; do rm -rf -- "$parent/$name"; done',
        ],
        [workspacePath(root, request.parent), ...names],
        context,
      );
      if (result.code !== 0) throw new Error("Path escapes the computer workspace");
    }
    if (names.length !== request.names.length)
      throw new Error("Path escapes the computer workspace");
    return [];
  }

  /** The runner stops the run's commands itself; each abort kills its process group. */
  async cancelRunWork() {}

  listFiles(computer: ComputerRef, directory: string, context: AdapterContext) {
    return this.shell.listFiles(computer, directory, context).catch(notFound);
  }

  readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options: { maxBytes: number },
  ) {
    return this.shell.readFile(computer, filePath, context, options).catch(notFound);
  }

  writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    return this.shell.writeFile(computer, file, context);
  }

  exportWorkspace(computer: ComputerRef, context: AdapterContext) {
    return this.shell.exportWorkspace(computer, context);
  }

  async snapshot(computer: ComputerRef, _context: AdapterContext) {
    return { id: `desktop-snap-${computer.id}`, createdAt: new Date().toISOString() };
  }

  async stop(computer: ComputerRef, context: AdapterContext) {
    const result = await this.script(
      ['[ -d "$1" ] || exit 0', ': > "$1.stopped"'],
      [computer.providerRef],
      context,
    );
    if (result.code !== 0) throw new HostComputerError("Could not reach Linux on this PC");
  }

  /** The workspace is the person's own files on their own PC: it stays, marked stopped. */
  destroy(computer: ComputerRef, context: AdapterContext) {
    return this.stop(computer, context);
  }

  cancelAllCommands() {
    for (const abort of [...this.live]) abort();
  }

  /** The distribution user's home, looked up once per distribution. */
  private home(): Promise<string> {
    const distro = this.options.distro();
    const key = distro ?? "";
    let home = this.homes.get(key);
    if (!home) {
      home = this.lookupHome();
      this.homes.set(key, home);
      // A distribution installed or started later is looked up again.
      home.catch(() => {
        if (this.homes.get(key) === home) this.homes.delete(key);
      });
    }
    return home;
  }

  private async lookupHome() {
    const context = {
      operationId: "wsl-home",
      traceId: "wsl-home",
      spaceId: "local",
      userId: "local",
      signal: AbortSignal.timeout(60_000),
    };
    const result = await this.script(['printf "%s" "$HOME"'], [], context).catch(
      (error: unknown) => {
        if (error instanceof HostComputerError) throw error;
        throw new HostComputerError(NOT_INSTALLED);
      },
    );
    const home = result.stdout.trim();
    if (result.code !== 0 || !home.startsWith("/") || /[\n\0]/.test(home))
      throw new HostComputerError(NOT_INSTALLED);
    return home.replace(/\/+$/, "") || "/";
  }

  /** A short POSIX script, run without the tools a workspace needs so it can report them missing. */
  private async script(lines: string[], args: string[], context: AdapterContext) {
    const output = { stdout: "", stderr: "" };
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    let code = 1;
    for await (const event of this.exec(
      { id: "wsl", botId: "wsl", kind: "desktop", providerRef: "" },
      ["/bin/sh", "-c", lines.join("\n"), "rakazo", ...args],
      context.signal,
      60_000,
    )) {
      if (event.type === "exit") code = event.code;
      else output[event.type] += decoders[event.type].decode(event.data, { stream: true });
      if (output.stdout.length + output.stderr.length > 1024 * 1024)
        throw new Error("Linux command output is too large");
    }
    return { code, ...output };
  }
}

/** A missing file reads as missing, which the runner may tell the bot, not as a failure. */
function notFound(error: unknown): never {
  if (error instanceof Error && /No such file or directory/.test(error.message))
    throw Object.assign(new Error("computer file not found"), { code: "ENOENT" });
  throw error;
}
