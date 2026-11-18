import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HostComputerFrame, HostComputerRequest, UserDeviceGateway } from "@rakazo/adapters";
import { createHostComputerRunner, UserDeviceOfflineError } from "@rakazo/adapters";
import type { Bot } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "./index.js";
import { asSystem } from "./system-db.js";

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;
const ORIGIN = "http://127.0.0.1:5173";

describeIntegration("a bot's computer on its owner's PC", () => {
  let app: App;
  let db: PrismaClient;
  let stop: () => Promise<void>;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-device-computer-"));
  const pcRoot = path.join(dataDir, "pc");
  /** The owner's one PC: the desktop app's own runner, reached as the device link reaches it. */
  const runner = createHostComputerRunner({ root: pcRoot });
  runner.setEnabled(true);
  const pc = { owner: "", online: true, requests: [] as HostComputerRequest[] };
  const devices: UserDeviceGateway = {
    async connected(userId) {
      return userId === pc.owner && pc.online
        ? { deviceId: "pc-1", name: "Office PC", platform: "linux" }
        : null;
    },
    async pairedSince() {
      return null;
    },
    async *request<T>(userId: string, request: HostComputerRequest, _signal: AbortSignal) {
      if (userId !== pc.owner || !pc.online) throw new UserDeviceOfflineError();
      pc.requests.push(request);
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

  beforeAll(async () => {
    const { createApp } = await import("@rakazo/api/app");
    const handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      userDevices: devices,
    });
    app = handles.app;
    db = asSystem(handles.prisma);
    stop = handles.stop;
  });

  afterAll(async () => {
    runner.close();
    await stop?.();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("runs the owner's bot on their PC, refuses everyone else, and moves back to the server", async () => {
    const owner = await signup(app, `pc-owner-${stamp}@rakazo.test`, "Dana");
    const me = await rpc<{ userId: string; spaceId: string }>(app, owner, "me");
    pc.owner = me.userId;
    await rpc(app, owner, "autoReview/set", { mode: "never" });
    const bot = await rpc<Bot>(app, owner, "bots/create", {
      name: "Builder",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    expect(bot.ownerId).toBe(me.userId);
    await expect(
      rpc(app, owner, "bots/setComputer", { botId: bot.id, mode: "team", onUserDevice: true }),
    ).rejects.toThrow("400");
    const moved = await rpc<Bot>(app, owner, "bots/setComputer", {
      botId: bot.id,
      mode: "dedicated",
      onUserDevice: true,
    });
    expect([moved.computerMode, moved.computerOnUserDevice]).toEqual(["dedicated", true]);

    await sendAndWait(
      owner,
      bot.id,
      "write a file in your home called notes/result.txt that says on-the-pc",
    );
    const homeKey = (
      await db.bot.findUniqueOrThrow({ where: { id: bot.id }, include: { computer: true } })
    ).computer!.homeKey;
    // The file is on the PC, in the workspace the runner keeps for this bot's computer.
    const workspace = path.join(
      pcRoot,
      "desktop-computers",
      createHash("sha256").update(`computer:${homeKey}`).digest("hex"),
    );
    expect(await readFile(path.join(workspace, "notes/result.txt"), "utf8")).toContain("on-the-pc");
    expect(pc.requests.every((request) => request.target === "computer")).toBe(true);
    const read = await rpc<{ content: string }>(app, owner, "computer/readFile", {
      botId: bot.id,
      path: "notes/result.txt",
    });
    expect(read.content).toContain("on-the-pc");

    // Another person in the Space reaches neither the choice nor the PC's files.
    const lee = await signup(app, `pc-member-${stamp}@rakazo.test`, "Lee");
    const invite = await rpc<{ url: string }>(app, owner, "spaces/invites/create", {
      spaceId: me.spaceId,
    });
    await rpc(app, lee, "spaces/invites/accept", { token: invite.url.split("/").at(-1) });
    const asMember = { space: me.spaceId };
    const before = pc.requests.length;
    await expect(
      rpc(app, lee, "computer/readFile", { botId: bot.id, path: "notes/result.txt" }, asMember),
    ).rejects.toThrow("Only Dana can use it");
    expect(pc.requests.slice(before).some((request) => request.method === "readFile")).toBe(false);

    // With the app closed, the owner is told where to open it.
    pc.online = false;
    await expect(
      rpc(app, owner, "computer/readFile", { botId: bot.id, path: "notes/result.txt" }),
    ).rejects.toThrow("Open the Rakazo app on Dana's PC to use this computer.");

    // Back to the server's computer, even while the PC is off; only the owner may send it back.
    const back = await rpc<Bot>(app, owner, "bots/setComputer", {
      botId: bot.id,
      mode: "dedicated",
      onUserDevice: false,
    });
    expect(back.computerOnUserDevice).toBe(false);
    await expect(
      rpc(
        app,
        lee,
        "bots/setComputer",
        { botId: bot.id, mode: "dedicated", onUserDevice: true },
        asMember,
      ),
    ).rejects.toThrow("Only the bot's owner");
    pc.online = true;
    const requests = pc.requests.length;
    await sendAndWait(
      owner,
      bot.id,
      "write a file in your home called notes/server.txt that says on-the-server",
    );
    expect(pc.requests.length).toBe(requests);
    const computer = await db.bot.findUniqueOrThrow({
      where: { id: bot.id },
      include: { computer: true },
    });
    expect(computer.computer).toMatchObject({ kind: "fake", onUserDevice: false });
  }, 120_000);

  async function sendAndWait(cookie: string, botId: string, text: string) {
    const { runId } = await rpc<{ runId: string }>(app, cookie, "threads/send", { botId, text });
    for (let attempt = 0; attempt < 600; attempt++) {
      const run = await db.run.findUnique({
        where: { id: runId },
        select: { status: true, error: true },
      });
      if (run && ["completed", "failed", "cancelled"].includes(run.status)) {
        expect(run).toMatchObject({ status: "completed" });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`run ${runId} did not finish`);
  }
});

async function signup(app: App, email: string, name: string) {
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email, password: "test-password-123", name }),
  });
  expect(response.status).toBeLessThan(400);
  return sessionCookieHeader(response);
}

async function rpc<T>(
  app: App,
  cookie: string,
  proc: string,
  body: unknown = {},
  options: { space?: string } = {},
): Promise<T> {
  const res = await app.request(`/rpc/${proc}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin: ORIGIN,
      ...(options.space ? { "x-rakazo-space-id": options.space } : {}),
    },
    body: JSON.stringify({ json: body }),
  });
  const text = await res.text();
  const parsed = JSON.parse(text) as {
    json?: T & { message?: string };
    error?: { message?: string };
  };
  if (res.status >= 400 || parsed.error)
    throw new Error(
      `${proc} ${res.status}: ${parsed.error?.message ?? parsed.json?.message ?? text}`,
    );
  return parsed.json as T;
}
