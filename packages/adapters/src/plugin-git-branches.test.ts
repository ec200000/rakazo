import { describe, expect, it } from "vitest";
import type { GitRunner } from "./plugin-git.js";
import { listGitBranches, mergeGitHosts, parseLsRemoteBranches } from "./plugin-git.js";

const SHA = "a".repeat(40);

describe("parseLsRemoteBranches", () => {
  it("puts the default branch first and the rest in order", () => {
    expect(
      parseLsRemoteBranches(
        [
          "ref: refs/heads/main\tHEAD",
          `${SHA}\tHEAD`,
          `${SHA}\trefs/heads/release/1.2`,
          `${SHA}\trefs/heads/dev`,
          `${SHA}\trefs/heads/main`,
          "",
        ].join("\n"),
      ),
    ).toEqual({ branches: ["main", "dev", "release/1.2"], defaultBranch: "main" });
  });

  it("has no default branch for an empty repository", () => {
    expect(parseLsRemoteBranches("")).toEqual({ branches: [], defaultBranch: null });
  });
});

describe("listGitBranches", () => {
  it("lists with the host's credential and refuses hosts that aren't allowed", async () => {
    const calls: { args: string[]; header: string | undefined }[] = [];
    const run: GitRunner = async (args, options) => {
      const index = Object.entries(options.env).find(
        ([key, value]) =>
          key.startsWith("GIT_CONFIG_KEY_") && String(value).endsWith("extraHeader"),
      )?.[0];
      calls.push({
        args,
        header: index ? options.env[index.replace("KEY", "VALUE")] : undefined,
      });
      return Buffer.from(`ref: refs/heads/main\tHEAD\n${SHA}\trefs/heads/main\n`);
    };
    const hosts = new Map([["git.example", { username: "u", token: "t" }]]);
    await expect(listGitBranches("https://git.example/team/repo", { hosts, run })).resolves.toEqual(
      { branches: ["main"], defaultBranch: "main" },
    );
    expect(calls[0]?.args).toEqual([
      "ls-remote",
      "--symref",
      "--",
      "https://git.example/team/repo",
      "HEAD",
      "refs/heads/*",
    ]);
    expect(calls[0]?.header).toBe(`Authorization: Basic ${Buffer.from("u:t").toString("base64")}`);
    await expect(listGitBranches("https://other.example/r", { hosts, run })).rejects.toThrow(
      /isn't allowed/,
    );
  });
});

describe("mergeGitHosts", () => {
  it("prefers the earlier map, borrowing a later token for a host listed without one", () => {
    const merged = mergeGitHosts(
      new Map([
        ["A.example", { username: "oauth2" }],
        ["b.example", { username: "me", token: "mine" }],
      ]),
      new Map([
        ["a.example", { username: "conn", token: "from-integrations" }],
        ["b.example", { username: "server", token: "shared" }],
      ]),
    );
    expect(merged.get("a.example")).toEqual({ username: "conn", token: "from-integrations" });
    expect(merged.get("b.example")).toEqual({ username: "me", token: "mine" });
  });
});
