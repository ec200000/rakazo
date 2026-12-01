import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitBranchNameSchema, GitRepositoryUrlSchema } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createRemoteBranch,
  listRemoteBranches,
  REPO_COMMIT_SCRIPT,
  REPO_PULL_SCRIPT,
  REPO_PUSH_SCRIPT,
  REPO_STATUS_SCRIPT,
  REPO_SYNC_SCRIPT,
  repositoryCredential,
  repositoryFolder,
  repositoryGitEnv,
  sharedRepositoryDir,
} from "./bot-repository.js";
import type { GitRunner } from "./plugin-git.js";
import { runGit } from "./plugin-git.js";
import { botRepositoryInstruction } from "./run-instructions.js";
import { REPO_TOOL_NAMES } from "./run-tool-selection.js";
import { botRepositoryPlan } from "./run-tools-repo.js";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
let root: string;
let origin: string;
let home: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, env: ENV }).toString().trim();
}

function script(source: string, vars: Record<string, string>) {
  try {
    const stdout = execFileSync("bash", ["-c", source], {
      cwd: home,
      env: { ...ENV, ...vars },
      stdio: ["ignore", "pipe", "pipe"],
    }).toString();
    return { code: 0, out: stdout };
  } catch (error) {
    const failed = error as { status: number; stdout: Buffer; stderr: Buffer };
    return { code: failed.status, out: `${failed.stdout}${failed.stderr}` };
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "bot-repository-test-"));
  const work = join(root, "work");
  origin = join(root, "origin.git");
  home = join(root, "home");
  mkdirSync(work);
  mkdirSync(home);
  git(work, "init", "--quiet", "--initial-branch=main");
  git(work, "config", "user.email", "t@example.test");
  git(work, "config", "user.name", "T");
  writeFileSync(join(work, "app.txt"), "v1\n");
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", "first");
  git(work, "checkout", "--quiet", "-b", "feature/existing");
  writeFileSync(join(work, "feature.txt"), "f\n");
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", "feature");
  execFileSync("git", ["clone", "--quiet", "--bare", work, origin], { env: ENV });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const vars = (branch: string) => ({
  REPO_URL: origin,
  REPO_DIR: "repos/app",
  REPO_BASE: "main",
  REPO_BRANCH: branch,
  REPO_USER_NAME: "Itay",
  REPO_USER_EMAIL: "itay@example.test",
});

describe("repository scripts", () => {
  it("creates the person's new branch from the base, and tracks an existing one", () => {
    const created = script(REPO_SYNC_SCRIPT, vars("users/itay/new-work"));
    expect(created.code).toBe(0);
    expect(created.out).toContain("Created users/itay/new-work from origin/main");
    const repo = join(home, "repos/app");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("users/itay/new-work");
    expect(git(repo, "config", "user.name")).toBe("Itay");

    const tracked = script(REPO_SYNC_SCRIPT, vars("feature/existing"));
    expect(tracked.code).toBe(0);
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/existing");
    expect(git(repo, "log", "-1", "--format=%s")).toBe("feature");
  });

  it("only pushes the working branch", () => {
    const repo = join(home, "repos/app");
    script(REPO_SYNC_SCRIPT, vars("users/itay/new-work"));
    writeFileSync(join(repo, "app.txt"), "v2\n");
    git(repo, "commit", "--quiet", "-am", "change");
    const refused = script(REPO_PUSH_SCRIPT, vars("feature/existing"));
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain("not the working branch feature/existing");
    const pushed = script(REPO_PUSH_SCRIPT, vars("users/itay/new-work"));
    expect(pushed.code).toBe(0);
    expect(git(origin, "log", "-1", "--format=%s", "users/itay/new-work")).toBe("change");
  });

  it("asks for a branch instead of inventing one, and reports status without the network", () => {
    const none = script(REPO_SYNC_SCRIPT, vars(""));
    expect(none.code).toBe(0);
    expect(none.out).toContain("Ask the person to choose one in the Branch box");
    expect(script(REPO_STATUS_SCRIPT, vars("x")).out).toContain("Repository: repos/app");
    expect(script(REPO_STATUS_SCRIPT, { ...vars("x"), REPO_DIR: "repos/none" }).out).toContain(
      "Not cloned yet",
    );
  });

  it("commits as the person, pulls from the base by merge or rebase, and force-pushes only when asked", () => {
    const repo = join(home, "repos/app");
    const branch = "users/itay/pull-work";
    expect(script(REPO_SYNC_SCRIPT, vars(branch)).code).toBe(0);
    // Someone else moves main on the server.
    const other = join(root, "other");
    execFileSync("git", ["clone", "--quiet", "--branch", "main", origin, other], { env: ENV });
    git(other, "config", "user.email", "o@example.test");
    git(other, "config", "user.name", "O");
    writeFileSync(join(other, "main.txt"), "m\n");
    git(other, "add", ".");
    git(other, "commit", "--quiet", "-m", "main moved");
    git(other, "push", "--quiet", "origin", "main");

    writeFileSync(join(repo, "mine.txt"), "mine\n");
    const committed = script(REPO_COMMIT_SCRIPT, {
      ...vars(branch),
      REPO_COMMIT_MESSAGE: "my work",
    });
    expect(committed.code).toBe(0);
    expect(git(repo, "log", "-1", "--format=%s %an")).toBe("my work Itay");
    expect(script(REPO_COMMIT_SCRIPT, { ...vars(branch), REPO_COMMIT_MESSAGE: "x" }).out).toContain(
      "Nothing to commit",
    );
    expect(script(REPO_PUSH_SCRIPT, vars(branch)).code).toBe(0);

    // Rebase onto the new main, keeping an uncommitted edit, then the plain push is refused.
    writeFileSync(join(repo, "scratch.txt"), "wip\n");
    const rebased = script(REPO_PULL_SCRIPT, {
      ...vars(branch),
      REPO_PULL_FROM: "base",
      REPO_PULL_REBASE: "1",
    });
    expect(rebased.code).toBe(0);
    expect(git(repo, "log", "--format=%s", "-2")).toBe("my work\nmain moved");
    expect(git(repo, "status", "--porcelain")).toContain("scratch.txt");
    expect(script(REPO_PUSH_SCRIPT, vars(branch)).code).not.toBe(0);
    expect(script(REPO_PUSH_SCRIPT, { ...vars(branch), REPO_PUSH_FORCE: "1" }).code).toBe(0);
    expect(git(origin, "log", "-1", "--format=%s", branch)).toBe("my work");

    // A conflicting change on main stops the merge and names the file.
    writeFileSync(join(other, "app.txt"), "theirs\n");
    git(other, "commit", "--quiet", "-am", "theirs");
    git(other, "push", "--quiet", "origin", "main");
    writeFileSync(join(repo, "app.txt"), "ours\n");
    git(repo, "commit", "--quiet", "-am", "ours");
    const conflict = script(REPO_PULL_SCRIPT, { ...vars(branch), REPO_PULL_FROM: "base" });
    expect(conflict.code).not.toBe(0);
    expect(conflict.out).toContain("Conflicts with origin/main in:\napp.txt");
    git(repo, "merge", "--abort");

    // The working branch's own copy on the server is pulled by default.
    expect(script(REPO_PULL_SCRIPT, vars(branch)).code).toBe(0);
    expect(script(REPO_PULL_SCRIPT, vars("feature/existing")).out).toContain(
      "not the working branch feature/existing",
    );
  });
});

describe("shared clones on a team computer", () => {
  function syncIn(teamRoot: string, botId: string, branch: string, name: string) {
    const cwd = join(teamRoot, "bots", botId);
    mkdirSync(cwd, { recursive: true });
    try {
      const out = execFileSync("bash", ["-c", REPO_SYNC_SCRIPT], {
        cwd,
        env: {
          ...ENV,
          ...vars(branch),
          REPO_USER_NAME: name,
          REPO_USER_EMAIL: `${name.toLowerCase()}@example.test`,
          REPO_SHARED_DIR: `../../${sharedRepositoryDir("https://ado.example/tfs/C/_git/app")}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }).toString();
      return { code: 0, out };
    } catch (error) {
      const failed = error as { status: number; stdout: Buffer; stderr: Buffer };
      return { code: failed.status, out: `${failed.stdout}${failed.stderr}` };
    }
  }

  it("gives each chat its own worktree of one clone, and survives saves, moves and deletions", () => {
    const team = join(root, "team");
    const shared = join(team, sharedRepositoryDir("https://ado.example/tfs/C/_git/app"));
    expect(syncIn(team, "a", "users/ada/one", "Ada").code).toBe(0);
    expect(syncIn(team, "b", "users/bo/two", "Bo").code).toBe(0);
    const a = join(team, "bots/a/repos/app");
    const b = join(team, "bots/b/repos/app");
    expect(existsSync(join(shared, "HEAD"))).toBe(true);
    // Worktrees: .git is a file pointing into the shared clone, and each is on its own branch.
    expect(execFileSync("test", ["-f", join(a, ".git")]).length).toBe(0);
    expect(git(a, "rev-parse", "--abbrev-ref", "HEAD")).toBe("users/ada/one");
    expect(git(b, "rev-parse", "--abbrev-ref", "HEAD")).toBe("users/bo/two");
    expect(git(a, "rev-parse", "--git-common-dir")).toBe(git(b, "rev-parse", "--git-common-dir"));
    // Each person's identity stays in their own worktree.
    expect(git(a, "config", "user.name")).toBe("Ada");
    expect(git(b, "config", "user.name")).toBe("Bo");
    writeFileSync(join(a, "a.txt"), "a\n");
    git(a, "add", ".");
    git(a, "commit", "--quiet", "-m", "from a");
    expect(git(a, "log", "-1", "--format=%an")).toBe("Ada");
    expect(script(REPO_PUSH_SCRIPT, { ...vars("users/ada/one"), REPO_DIR: a }).code).toBe(0);
    expect(git(origin, "log", "-1", "--format=%s", "users/ada/one")).toBe("from a");

    // A third chat on a branch another chat has checked out is refused, not given a mixed tree.
    const taken = syncIn(team, "c", "users/ada/one", "Cy");
    expect(taken.code).not.toBe(0);
    expect(taken.out).toMatch(/already (checked out|used by worktree)/);

    // A save that drops empty folders, then the whole home restored under another path.
    rmSync(join(shared, "refs/tags"), { recursive: true, force: true });
    const moved = join(root, "team-moved");
    renameSync(team, moved);
    expect(syncIn(moved, "a", "users/ada/one", "Ada").code).toBe(0);
    // The other chat's worktree was relinked by that sync, not forgotten.
    expect(git(join(moved, "bots/b/repos/app"), "rev-parse", "--abbrev-ref", "HEAD")).toBe(
      "users/bo/two",
    );
    expect(git(join(moved, "bots/a/repos/app"), "log", "-1", "--format=%s")).toBe("from a");

    // A deleted chat's branch is free again for another chat.
    rmSync(join(moved, "bots/a"), { recursive: true, force: true });
    rmSync(join(moved, "bots/c"), { recursive: true, force: true });
    expect(syncIn(moved, "c", "users/ada/one", "Cy").code).toBe(0);
    expect(git(join(moved, "bots/c/repos/app"), "log", "-1", "--format=%s")).toBe("from a");
  });
});

describe("repository credentials", () => {
  const scope = { spaceId: "s", userId: "u" };
  const deps = (installs: Array<{ source: string; secretId: string }>, token = "pat-123") => ({
    prisma: {
      capabilityInstall: { findMany: vi.fn().mockResolvedValue(installs) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "sec", ciphertext: "c" }) },
    },
    secretStore: { load: vi.fn().mockResolvedValue(token) },
  });

  it("uses the person's connection for the same server only", async () => {
    const url = "https://ado.example/tfs/DefaultCollection/Pay/_git/api";
    const found = await repositoryCredential(
      deps([
        { source: "https://other.example/api", secretId: "x" },
        { source: "https://ado.example/tfs/DefaultCollection", secretId: "sec" },
      ]) as never,
      scope,
      url,
    );
    expect(found?.header).toBe(`Basic ${Buffer.from(":pat-123").toString("base64")}`);
    expect(found?.secrets).toContain("pat-123");
    expect(
      await repositoryCredential(
        deps([{ source: "https://other.example/api", secretId: "x" }]) as never,
        scope,
        url,
      ),
    ).toBeNull();
  });

  it("hands git the header for that origin only", () => {
    const env = repositoryGitEnv(
      "https://ado.example/tfs/C/_git/api",
      { header: "Basic abc", secrets: [], source: "connection" },
      "/tmp/ca.pem",
    );
    expect(env).toEqual({
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.https://ado.example/.extraHeader",
      GIT_CONFIG_VALUE_0: "Authorization: Basic abc",
      GIT_CONFIG_KEY_1: "http.sslCAInfo",
      GIT_CONFIG_VALUE_1: "/tmp/ca.pem",
    });
  });

  it("lists branches from ls-remote", async () => {
    const run = vi
      .fn()
      .mockResolvedValue(
        Buffer.from("a1\trefs/heads/main\nb2\trefs/heads/feature/x\nc3\trefs/tags/v1\n"),
      );
    expect(await listRemoteBranches("https://ado.example/r", null, run)).toEqual([
      "feature/x",
      "main",
    ]);
    expect(run.mock.calls[0]![0]).toEqual([
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.https.allow=always",
      "ls-remote",
      "--heads",
      "--",
      "https://ado.example/r",
    ]);
  });

  it("creates a branch on the server at the base's tip, and never moves an existing one", async () => {
    // Real git against a local origin: only the https-only guard is lifted for the test.
    const local: GitRunner = (args, options) =>
      runGit(
        args.filter(
          (arg, i) =>
            !arg.startsWith("protocol.") && !(arg === "-c" && args[i + 1]?.startsWith("protocol.")),
        ),
        options,
      );
    const url = `file://${origin}`;
    const mainTip = git(origin, "rev-parse", "refs/heads/main");
    await createRemoteBranch(url, null, "main", "feature/new-one", local);
    expect(git(origin, "rev-parse", "refs/heads/feature/new-one")).toBe(mainTip);

    await expect(
      createRemoteBranch(url, null, "feature/existing", "feature/new-one", local),
    ).rejects.toThrow();
    expect(git(origin, "rev-parse", "refs/heads/feature/new-one")).toBe(mainTip);
  });
});

describe("repository settings", () => {
  it("names folders after the repository", () => {
    expect(repositoryFolder("https://ado.example/tfs/C/Pay%20Team/_git/api.git")).toBe("repos/api");
  });

  it("accepts git branch names and https clone URLs only", () => {
    for (const ok of ["main", "feature/login", "users/itay/fix-1"])
      expect(GitBranchNameSchema.safeParse(ok).success).toBe(true);
    for (const bad of ["-x", "a..b", "a b", "x.lock", "a/", "a@{1}"])
      expect(GitBranchNameSchema.safeParse(bad).success).toBe(false);
    expect(GitRepositoryUrlSchema.safeParse("https://ado.example/_git/r").success).toBe(true);
    for (const bad of ["http://ado.example/r", "https://me:pat@ado.example/r", "git@host:r"])
      expect(GitRepositoryUrlSchema.safeParse(bad).success).toBe(false);
  });

  it("tells the bot its repositories and to ask for a branch it does not have", () => {
    expect(botRepositoryInstruction(botRepositoryPlan({ repos: [], repoBranch: null }))).toBe("");
    const waiting = botRepositoryInstruction(
      botRepositoryPlan({ repos: [{ url: "https://ado.example/_git/r" }], repoBranch: null }),
    );
    expect(waiting).toContain("folder repos/r, base branch main");
    expect(waiting).toContain("ask them to choose or type one in the Branch box");
    const two = botRepositoryPlan({
      repos: [
        { url: "https://a/_git/service", baseBranch: "dev", jenkinsJob: "team/job/service" },
        { url: "https://b/_git/service", baseBranch: "main" },
        { url: "https://a/_git/client", baseBranch: "not a branch!" },
      ],
      repoBranch: "feature/login",
    });
    expect(two.repositories.map((repo) => [repo.folder, repo.baseBranch, repo.jenkinsJob])).toEqual(
      [
        ["repos/service", "dev", "team/job/service"],
        ["repos/service-2", "main", null],
        ["repos/client", "main", null],
      ],
    );
    const offer = botRepositoryInstruction(two);
    expect(offer).toContain("You work on 3 git repositories");
    expect(offer).toContain("working branch feature/login");
    expect(offer).toContain("for each repository you pushed, call ask_user");
    expect(offer).toContain("workItemRefs");
    // A bot from before the list keeps its one repository.
    expect(
      botRepositoryPlan({ repoUrl: "https://a/_git/old", repoBaseBranch: "trunk" }).repositories,
    ).toEqual([
      { url: "https://a/_git/old", baseBranch: "trunk", jenkinsJob: null, folder: "repos/old" },
    ]);
    expect([...REPO_TOOL_NAMES]).toEqual([
      "repo_status",
      "repo_sync",
      "repo_add",
      "repo_pull",
      "repo_push",
    ]);
  });
});
