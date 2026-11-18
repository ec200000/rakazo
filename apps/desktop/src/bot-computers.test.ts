import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareBotComputers } from "./bot-computers.js";

/** Lists two distributions the way older wsl.exe versions do, in UTF-16. */
const FAKE_WSL = `#!/bin/sh
if [ "$1" = "-l" ]; then printf 'U\\000b\\000u\\000n\\000t\\000u\\000\\r\\000\\n\\000D\\000e\\000b\\000i\\000a\\000n\\000\\r\\000\\n\\000'; exit 0; fi
exit 1
`;

describe("bot computers on this PC", () => {
  let dir: string;
  let command: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "rakazo-bot-computers-"));
    command = path.join(dir, "wsl.exe");
    await writeFile(command, FAKE_WSL);
    await chmod(command, 0o755);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("leaves other systems' bot computers to the native runner", async () => {
    expect(await prepareBotComputers(dir, { platform: "darwin", command })).toEqual({});
  });

  it("keeps the chosen distribution across launches and refuses one not installed", async () => {
    const first = await prepareBotComputers(dir, { platform: "win32", command });
    expect(first.computer).toBeDefined();
    expect(await first.linux?.()).toEqual({ distros: ["Ubuntu", "Debian"], distro: null });
    await first.setDistro?.("Debian");
    await expect(first.setDistro?.("--help")).rejects.toThrow("not installed");
    expect(JSON.parse(await readFile(path.join(dir, "bot-computers.json"), "utf8"))).toEqual({
      distro: "Debian",
    });
    const next = await prepareBotComputers(dir, { platform: "win32", command });
    expect((await next.linux?.())?.distro).toBe("Debian");
    await next.setDistro?.(null);
    expect((await next.linux?.())?.distro).toBeNull();
  });
});
