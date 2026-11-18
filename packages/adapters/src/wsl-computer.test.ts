import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { ProcessEvent } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostComputerFrame } from "./host-computer-protocol.js";
import { createHostComputerRunner, HostComputerError } from "./host-computer-runner.js";
import { listWslDistros, parseWslDistros, WslComputer, wslRawExec } from "./wsl-computer.js";

/** GNU find and stat, as WSL distributions ship; macOS has the BSD ones. */
const gnuTools = spawnSync("find", ["--version"]).status === 0;

/** Stands in for wsl.exe: records the distribution and runs what follows --exec with bash. */
const FAKE_WSL = `#!/bin/sh
if [ "$1" = "-l" ]; then printf '%s' "$FAKE_WSL_LIST" | base64 -d; exit 0; fi
if [ "$1" = "-d" ]; then printf '%s\\n' "$2" >> "$FAKE_WSL_LOG"; shift 2; fi
[ "$1" = "--exec" ] || { echo "unexpected arguments: $*" >&2; exit 2; }
shift
export HOME="$FAKE_WSL_HOME"
exec "$@"
`;

const context = (signal = new AbortController().signal) => ({
  operationId: "test",
  traceId: "test",
  spaceId: "test",
  userId: "test",
  signal,
});

async function events(stream: AsyncIterable<ProcessEvent>) {
  let stdout = "";
  let stderr = "";
  let code: number | undefined;
  for await (const event of stream) {
    if (event.type === "stdout") stdout += event.data;
    else if (event.type === "stderr") stderr += event.data;
    else if (event.type === "exit") code = event.code;
  }
  return { stdout, stderr, code };
}

describe("WSL computer", () => {
  let dir: string;
  let fake: string;
  let distro: string | null;
  let computer: WslComputer;
  const saved = { ...process.env };

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "rakazo-wsl-test-")));
    fake = path.join(dir, "wsl.exe");
    await writeFile(fake, FAKE_WSL);
    await chmod(fake, 0o755);
    process.env.FAKE_WSL_HOME = path.join(dir, "home");
    process.env.FAKE_WSL_LOG = path.join(dir, "distros.log");
    distro = null;
    computer = new WslComputer({ command: fake, distro: () => distro });
  });
  afterEach(async () => {
    computer.cancelAllCommands();
    process.env = { ...saved };
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps each workspace under the distribution user's home", async () => {
    const ref = await computer.provision({ botId: "a".repeat(64) }, context());
    expect(ref).toMatchObject({
      kind: "desktop",
      providerRef: `${dir}/home/.rakazo/computers/${"a".repeat(64)}`,
      fresh: true,
    });
    expect(await computer.environment()).toEqual({
      platform: "linux",
      home: `${dir}/home`,
      shell: "/bin/bash",
    });
    expect(await computer.isRunning(ref, context())).toBe(true);
    expect((await computer.provision({ botId: "a".repeat(64) }, context())).fresh).toBe(false);
    await computer.stop(ref, context());
    expect(await computer.isRunning(ref, context())).toBe(false);
    await computer.provision({ botId: "a".repeat(64) }, context());
    expect(await computer.isRunning(ref, context())).toBe(true);
  });

  it("passes arguments, environment and folder over stdin, never through wsl.exe's command line", async () => {
    const ref = await computer.provision({ botId: "k" }, context());
    await computer.workspaceDirectories(ref, { action: "ensure", paths: ["src/app"] }, context());
    const argument = `it's "quoted" $HOME \`date\` \\ \n second line ✓`;
    const result = await events(
      computer.execute(
        ref,
        {
          argv: [
            "bash",
            "-c",
            'printf "%s|%s|%s" "$1" "$GREETING" "$PWD"; echo oops >&2; exit 3',
            "x",
            argument,
          ],
          cwd: "src/app",
          env: { GREETING: "hello 'there'" },
        },
        context(),
      ),
    );
    expect(result).toEqual({
      stdout: `${argument}|hello 'there'|${ref.providerRef}/src/app`,
      stderr: "oops\n",
      code: 3,
    });
  });

  it("runs in the chosen distribution and refuses names that read as options", async () => {
    distro = "Ubuntu-24.04";
    const ref = await computer.provision({ botId: "k" }, context());
    await events(computer.execute(ref, { argv: ["true"] }, context()));
    expect((await readFile(process.env.FAKE_WSL_LOG!, "utf8")).trim().split("\n")).toContain(
      "Ubuntu-24.04",
    );
    distro = "--exec";
    await expect(computer.environment()).rejects.toBeInstanceOf(HostComputerError);
  });

  it("passes a command's input and output byte for byte", async () => {
    const content = Buffer.from(Array.from({ length: 70_000 }, (_, index) => index % 256));
    const output: Buffer[] = [];
    let code: number | undefined;
    const exec = wslRawExec({ command: fake, distro: () => null }, new Set());
    for await (const event of exec(
      { id: "x", botId: "x", kind: "desktop", providerRef: "" },
      ["cat"],
      new AbortController().signal,
      10_000,
      Readable.from([content]),
    )) {
      if (event.type === "stdout") output.push(event.data);
      if (event.type === "exit") code = event.code;
    }
    expect(code).toBe(0);
    expect(Buffer.concat(output).equals(content)).toBe(true);
  });

  it.skipIf(!gnuTools)("writes files through stdin", async () => {
    const ref = await computer.provision({ botId: "k" }, context());
    const content = new Uint8Array(Array.from({ length: 4096 }, (_, index) => index % 256));
    await computer.writeFile(ref, { path: "data/blob.bin", content, executable: true }, context());
    const written = await readFile(path.join(ref.providerRef, "data/blob.bin"));
    expect(new Uint8Array(written)).toEqual(content);
  });

  it.skipIf(!gnuTools)("lists, reads and exports workspace files", async () => {
    const ref = await computer.provision({ botId: "k" }, context());
    await computer.writeFile(
      ref,
      { path: "notes/a.txt", content: Buffer.from("hello") },
      context(),
    );
    expect(await computer.listFiles(ref, "notes", context())).toEqual([
      { path: "notes/a.txt", kind: "file", size: 5 },
    ]);
    expect(
      Buffer.from(await computer.readFile(ref, "notes/a.txt", context(), { maxBytes: 100 })),
    ).toEqual(Buffer.from("hello"));
    await expect(
      computer.readFile(ref, "notes/missing.txt", context(), { maxBytes: 100 }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const exported = [];
    for await (const file of computer.exportWorkspace(ref, context())) exported.push(file.path);
    expect(exported).toEqual(["notes/a.txt"]);
  });

  it("kills the command inside Linux when the request is aborted", async () => {
    const ref = await computer.provision({ botId: "k" }, context());
    const controller = new AbortController();
    const pidFile = path.join(dir, "child.pid");
    const running = events(
      computer.execute(
        ref,
        { argv: ["bash", "-c", `sleep 30 & echo $! > ${pidFile}; wait`] },
        context(controller.signal),
      ),
    );
    let pid = "";
    for (let attempt = 0; attempt < 100 && !pid; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      pid = (await readFile(pidFile, "utf8").catch(() => "")).trim();
    }
    expect(pid).toMatch(/^\d+$/);
    controller.abort();
    expect((await running).code).toBe(130);
    let alive = true;
    for (let attempt = 0; attempt < 80 && alive; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      alive = spawnSync("kill", ["-0", pid]).status === 0;
    }
    expect(alive).toBe(false);
  }, 15_000);

  it("says how to install Linux when wsl.exe or a distribution is missing", async () => {
    const missing = new WslComputer({ command: path.join(dir, "absent.exe"), distro: () => null });
    await expect(missing.provision({ botId: "k" }, context())).rejects.toThrow(/wsl --install/);
  });

  it("serves only a bot's computer requests from the distribution", async () => {
    const runner = createHostComputerRunner({ root: path.join(dir, "native"), computer });
    runner.setEnabled(true);
    async function call(input: Record<string, unknown>) {
      const frames: HostComputerFrame<unknown>[] = [];
      const request = runner.begin()!;
      try {
        await request.run(input, { open() {}, write: (frame) => void frames.push(frame) });
      } finally {
        request.end();
      }
      return frames;
    }
    const provisioned = await call({ method: "provision", botId: "bot-1", target: "computer" });
    expect(provisioned[0]).toMatchObject({ value: { kind: "desktop", botId: "bot-1" } });
    const environment = await call({ method: "environment", botId: "bot-1", target: "computer" });
    expect(environment[0]).toEqual({
      value: { platform: "linux", home: `${dir}/home`, shell: "/bin/bash" },
    });
    // The user's computer tools keep running natively on this device.
    const native = await call({ method: "environment", botId: "bot-1" });
    expect((native[0] as { value: { platform: string } }).value.platform).toBe(process.platform);
    expect(
      await call({ method: "screenObserve", botId: "bot-1", target: "computer", app: "x" }),
    ).toEqual([{ error: "Screen control is not available on this computer." }]);
  });
});

describe("WSL distributions", () => {
  it("reads the UTF-16 list older wsl.exe versions print", () => {
    const utf16 = Buffer.from("﻿Ubuntu\r\nDebian\r\ndocker-desktop\r\n\r\n", "utf16le");
    expect(parseWslDistros(utf16)).toEqual(["Ubuntu", "Debian"]);
    expect(parseWslDistros(Buffer.from("Ubuntu-24.04\nkali-linux\n-x\n"))).toEqual([
      "Ubuntu-24.04",
      "kali-linux",
    ]);
  });

  it("lists nothing when wsl.exe is missing or fails", async () => {
    expect(await listWslDistros("/nonexistent/wsl.exe")).toEqual([]);
  });

  it("lists through wsl.exe", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rakazo-wsl-list-"));
    try {
      const fake = path.join(dir, "wsl.exe");
      await writeFile(fake, FAKE_WSL);
      await chmod(fake, 0o755);
      process.env.FAKE_WSL_LIST = Buffer.from("Ubuntu\r\n", "utf16le").toString("base64");
      expect(await listWslDistros(fake)).toEqual(["Ubuntu"]);
    } finally {
      delete process.env.FAKE_WSL_LIST;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
