import path from "node:path";
import { listWslDistros, WslComputer } from "@rakazo/adapters/wsl-computer";
import { readPrivateFile, writePrivateFile } from "./setup-store.js";

const SETTINGS_FILE = "bot-computers.json";
const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface BotComputers {
  /** Absent where the runner's native workspaces serve them. */
  computer?: WslComputer;
  /** The installed distributions and the chosen one, for the page's settings. */
  linux?: () => Promise<{ distros: string[]; distro: string | null }>;
  setDistro?: (distro: string | null) => Promise<void>;
}

/**
 * Where the computers of bots whose owner chose this PC run. On Windows that is a Linux
 * distribution (the default one unless the person picks another), so bots get the same tools
 * they have on a server's computer; elsewhere the runner's native workspace serves them.
 */
export async function prepareBotComputers(
  userDataDir: string,
  options: { platform?: NodeJS.Platform; command?: string } = {},
): Promise<BotComputers> {
  const file = path.join(userDataDir, SETTINGS_FILE);
  let distro: string | null = null;
  try {
    const saved = JSON.parse((await readPrivateFile(file, 1024)) ?? "null");
    if (typeof saved?.distro === "string" && DISTRO_NAME.test(saved.distro)) distro = saved.distro;
  } catch {
    /* An unreadable choice falls back to the default distribution. */
  }
  if ((options.platform ?? process.platform) !== "win32") return {};
  const command = options.command ?? "wsl.exe";
  const computer = new WslComputer({ command, distro: () => distro });
  return {
    computer,
    async linux() {
      return { distros: await listWslDistros(command), distro };
    },
    async setDistro(next: string | null) {
      if (next !== null && !(await listWslDistros(command)).includes(next))
        throw new Error("That Linux distribution is not installed");
      if (next === distro) return;
      await writePrivateFile(file, JSON.stringify({ distro: next }));
      // Commands still running belong to the previous distribution's workspaces.
      computer.cancelAllCommands();
      distro = next;
    },
  };
}
