/**
 * A bot's git repository: the person's credential for its server, the git settings that carry
 * it to one command, and the fixed scripts the repo tools run in the bot's computer. Branch names
 * always come from the person (the bot's Branch box); nothing here invents one.
 */

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { availableInSpace, itemSecretIn } from "@rakazo/db";
import { deploymentConfig } from "./deployment-config-file.js";
import type { GitRunner } from "./plugin-git.js";
import { extraCaBundle, gitHostCredentials, gitHostsFromConfig, runGit } from "./plugin-git.js";

export type RepositoryCredential = {
  /** The value of the Authorization header git sends to the repository's origin. */
  header: string;
  /** Values to redact from anything a command prints. */
  secrets: string[];
  /** Where it came from, for messages. */
  source: "connection" | "server";
};

function basic(username: string, token: string): RepositoryCredential["header"] {
  return `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}`;
}

/**
 * The person's credential for a repository: the API connection they made for that server
 * (Integrations, Azure DevOps), else the deployment's `git.hosts` entry for its host. Null when
 * neither has one; a public repository still clones without it.
 */
export async function repositoryCredential(
  deps: { prisma: PrismaClient; secretStore: SecretStore },
  scope: { spaceId: string; userId: string },
  repoUrl: string,
  options: { serverFallback?: boolean } = {},
): Promise<RepositoryCredential | null> {
  const url = new URL(repoUrl);
  const installs = await deps.prisma.capabilityInstall.findMany({
    where: { kind: "api", secretId: { not: null }, ...availableInSpace(scope) },
    select: { source: true, secretId: true },
    orderBy: { createdAt: "desc" },
  });
  for (const install of installs) {
    let origin: string;
    try {
      origin = new URL(install.source).origin;
    } catch {
      continue;
    }
    if (origin !== url.origin || !install.secretId) continue;
    const row = await deps.prisma.secret.findFirst({
      where: { id: install.secretId, ...itemSecretIn(scope) },
      select: { id: true, ciphertext: true },
    });
    if (!row) continue;
    const token = (await deps.secretStore.load(row.ciphertext, row.id)).trim();
    if (!token) continue;
    const [user, pass] = token.includes(":") ? token.split(/:(.*)/s) : ["", token];
    const header = basic(user ?? "", pass ?? "");
    return {
      header,
      secrets: [token, header, header.slice("Basic ".length)],
      source: "connection",
    };
  }
  // Pages that act as the person (pull requests, work items) never borrow the server's token.
  if (options.serverFallback === false) return null;
  const server = gitHostCredentials(gitHostsFromConfig(deploymentConfig()), url.hostname);
  if (server?.token) {
    const header = basic(server.username, server.token);
    return {
      header,
      secrets: [server.token, header, header.slice("Basic ".length)],
      source: "server",
    };
  }
  return null;
}

/** Environment that hands one git command the credential, for the repository's origin only. */
export function repositoryGitEnv(
  repoUrl: string,
  credential: RepositoryCredential | null,
  caFile?: string,
): Record<string, string> {
  const config: Array<[string, string]> = [];
  if (credential) {
    config.push([
      `http.${new URL(repoUrl).origin}/.extraHeader`,
      `Authorization: ${credential.header}`,
    ]);
  }
  if (caFile) config.push(["http.sslCAInfo", caFile]);
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(config.length),
  };
  for (const [index, [key, value]] of config.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return env;
}

/** The folder the repository lives in, under the bot's workspace: repos/<name>. */
export function repositoryFolder(repoUrl: string): string {
  const last = decodeURIComponent(
    new URL(repoUrl).pathname.split("/").filter(Boolean).at(-1) ?? "",
  );
  const name = last
    .replace(/\.git$/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "");
  return `repos/${name || "repository"}`;
}

export type BotRepositoryEntry = {
  url: string;
  baseBranch: string;
  jenkinsJob: string | null;
  /** repos/<name>, unique among the bot's repositories. */
  folder: string;
};

/** A bot's repositories with their folders; two repositories with one name get repos/<name>-2. */
export function botRepositoryEntries(
  repos: { url: string; baseBranch: string | null; jenkinsJob: string | null }[],
  defaultBase = "main",
): BotRepositoryEntry[] {
  const used = new Set<string>();
  return repos.flatMap((repo) => {
    let folder: string;
    try {
      folder = repositoryFolder(repo.url);
    } catch {
      return [];
    }
    let candidate = folder;
    for (let n = 2; used.has(candidate); n += 1) candidate = `${folder}-${n}`;
    used.add(candidate);
    return [
      {
        url: repo.url,
        baseBranch: repo.baseBranch || defaultBase,
        jenkinsJob: repo.jenkinsJob,
        folder: candidate,
      },
    ];
  });
}

/**
 * The person's name and email for commits in this repository only: in a worktree of a shared
 * clone they go in the worktree's own config, so chats of different people never mix them.
 */
const SET_IDENTITY = `scope=""
[ -f .git ] && scope="--worktree"
[ -n "\${REPO_USER_NAME:-}" ] && git config $scope user.name "$REPO_USER_NAME"
[ -n "\${REPO_USER_EMAIL:-}" ] && git config $scope user.email "$REPO_USER_EMAIL"`;

/**
 * Where the chats of one team computer keep their shared clone of a repository, relative to
 * the computer's root: shared/.git-repos/<name>-<hash>.git.
 */
export function sharedRepositoryDir(repoUrl: string): string {
  const name = repositoryFolder(repoUrl).slice("repos/".length);
  const hash = createHash("sha256")
    .update(repoUrl.replace(/\.git$/, ""))
    .digest("hex");
  return `shared/.git-repos/${name}-${hash.slice(0, 12)}.git`;
}

/**
 * Clones once, fetches, then switches to the person's branch (made from the base when new).
 * With REPO_SHARED_DIR (team computers) a new folder becomes a git worktree of one bare clone
 * that every chat on the computer shares; each sync first repairs what a save may have dropped
 * (empty folders) or moved (absolute worktree links) and forgets worktrees of deleted chats.
 * Folders cloned before stay plain clones.
 */
export const REPO_SYNC_SCRIPT = `set -eu
mkdir -p "$(dirname "$REPO_DIR")"
fetched=0
if [ -n "\${REPO_SHARED_DIR:-}" ] && [ ! -d "$REPO_DIR/.git" ]; then
  here="$(pwd)"
  mkdir -p "$REPO_SHARED_DIR"
  shared="$(cd "$REPO_SHARED_DIR" && pwd)"
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$shared.lock"
    flock -w 600 9
  fi
  if [ ! -f "$shared/HEAD" ]; then
    git init --quiet --bare "$shared"
    git -C "$shared" remote add origin "$REPO_URL"
    git -C "$shared" config extensions.worktreeConfig true
    git -C "$shared" config --unset core.bare
    git -C "$shared" config --worktree core.bare true
  fi
  mkdir -p "$shared/refs/heads" "$shared/refs/tags" "$shared/objects/info" "$shared/objects/pack"
  git -C "$shared" remote set-url origin "$REPO_URL"
  git -C "$shared" fetch --prune --no-tags origin
  fetched=1
  # Relink every chat's worktree of this clone (the home may have moved), then forget those
  # whose chat was deleted. Only worktrees naming this clone's own folder are touched.
  set --
  for wt in "$shared"/../../../bots/*/repos/*; do
    if [ -f "$wt/.git" ] && grep -q "/$(basename "$shared")/worktrees/" "$wt/.git"; then
      set -- "$@" "$(cd "$wt" && pwd)"
    fi
  done
  if [ "$#" -gt 0 ]; then git -C "$shared" worktree repair "$@" >/dev/null 2>&1 || true; fi
  git -C "$shared" worktree prune
  [ -f "$REPO_DIR/.git" ] || git -C "$shared" worktree add --quiet --detach "$here/$REPO_DIR" "origin/$REPO_BASE"
  if command -v flock >/dev/null 2>&1; then flock -u 9; fi
fi
if [ ! -e "$REPO_DIR/.git" ]; then git clone --no-tags "$REPO_URL" "$REPO_DIR"; fi
cd "$REPO_DIR"
[ -f .git ] || git remote set-url origin "$REPO_URL"
${SET_IDENTITY}
[ "$fetched" = 1 ] || git fetch --prune origin
if [ -z "\${REPO_BRANCH:-}" ]; then
  git status --short --branch
  echo "No working branch is set. Ask the person to choose one in the Branch box above the chat."
  exit 0
fi
if git show-ref --verify --quiet "refs/heads/$REPO_BRANCH"; then
  git checkout "$REPO_BRANCH"
  if git show-ref --verify --quiet "refs/remotes/origin/$REPO_BRANCH"; then
    git merge --ff-only "origin/$REPO_BRANCH" || echo "Local commits differ from origin/$REPO_BRANCH; left as they are."
  fi
elif git show-ref --verify --quiet "refs/remotes/origin/$REPO_BRANCH"; then
  git checkout -b "$REPO_BRANCH" --track "origin/$REPO_BRANCH"
else
  git checkout -b "$REPO_BRANCH" "origin/$REPO_BASE"
  echo "Created $REPO_BRANCH from origin/$REPO_BASE; it is not pushed yet."
fi
echo "Repository: $REPO_DIR"
git status --short --branch
git log --oneline -3`;

/** Pushes the working branch, and only it; REPO_PUSH_FORCE=1 replaces it after a rebase. */
export const REPO_PUSH_SCRIPT = `set -eu
cd "$REPO_DIR"
current="$(git rev-parse --abbrev-ref HEAD)"
if [ "$current" != "$REPO_BRANCH" ]; then
  echo "On $current, not the working branch $REPO_BRANCH. Run repo_sync first." >&2
  exit 1
fi
if [ "\${REPO_PUSH_FORCE:-0}" = 1 ]; then
  git push --force-with-lease --set-upstream origin "$REPO_BRANCH"
else
  git push --set-upstream origin "$REPO_BRANCH"
fi
git status --short --branch`;

/**
 * Brings the working branch up to date: from its own copy on the server (REPO_PULL_FROM=branch)
 * or from the base branch (base), by merge or, with REPO_PULL_REBASE=1, rebase. Uncommitted
 * changes are set aside and put back. A conflict stops with the repository mid-merge or
 * mid-rebase and the conflicting files listed.
 */
export const REPO_PULL_SCRIPT = `set -eu
cd "$REPO_DIR" 2>/dev/null || { echo "Not cloned yet: run repo_sync." >&2; exit 1; }
current="$(git rev-parse --abbrev-ref HEAD)"
if [ "$current" != "$REPO_BRANCH" ]; then
  echo "On $current, not the working branch $REPO_BRANCH. Run repo_sync first." >&2
  exit 1
fi
${SET_IDENTITY}
if [ "\${REPO_PULL_FROM:-branch}" = base ]; then source="$REPO_BASE"; else source="$REPO_BRANCH"; fi
git fetch --prune origin
if ! git show-ref --verify --quiet "refs/remotes/origin/$source"; then
  echo "origin has no branch $source yet; nothing to pull."
  git status --short --branch
  exit 0
fi
status=0
if [ "\${REPO_PULL_REBASE:-0}" = 1 ]; then
  git rebase --autostash "origin/$source" || status=$?
else
  git merge --autostash --no-edit "origin/$source" || status=$?
fi
if [ "$status" != 0 ]; then
  conflicts="$(git diff --name-only --diff-filter=U)"
  if [ -n "$conflicts" ]; then
    echo "Conflicts with origin/$source in:" >&2
    echo "$conflicts" >&2
  fi
  exit "$status"
fi
git status --short --branch
git log --oneline -3`;

/** Commits every change in the repository with the person's message, as the person. */
export const REPO_COMMIT_SCRIPT = `set -eu
cd "$REPO_DIR" 2>/dev/null || { echo "Not cloned yet." >&2; exit 1; }
${SET_IDENTITY}
git add -A
if git diff --cached --quiet; then
  echo "Nothing to commit."
  exit 0
fi
git commit --quiet -m "$REPO_COMMIT_MESSAGE"
git log --oneline -1
git status --short --branch`;

/** Local state only; needs no credential. */
export const REPO_STATUS_SCRIPT = `cd "$REPO_DIR" 2>/dev/null || { echo "Not cloned yet: run repo_sync."; exit 0; }
echo "Repository: $REPO_DIR"
git status --short --branch
echo "Recent commits:"
git log --oneline -5`;

/** Only https reaches a repository from the server; the credential rides in config, not the URL. */
const SERVER_GIT_PROTOCOL = ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always"];

/** A throwaway folder and environment for git commands the server runs against one repository. */
async function withServerGit<T>(
  repoUrl: string,
  credential: RepositoryCredential | null,
  base: NodeJS.ProcessEnv,
  work: (dir: string, env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "rakazo-git-"));
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: base.PATH,
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      ...repositoryGitEnv(repoUrl, credential, await extraCaBundle()),
    };
    for (const key of ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]) {
      if (base[key]) env[key] = base[key];
    }
    return await work(dir, env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The repository's branch names, read by the server with the person's credential. */
export async function listRemoteBranches(
  repoUrl: string,
  credential: RepositoryCredential | null,
  run: GitRunner = runGit,
  base: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  return withServerGit(repoUrl, credential, base, async (dir, env) => {
    const output = await run([...SERVER_GIT_PROTOCOL, "ls-remote", "--heads", "--", repoUrl], {
      cwd: dir,
      env,
      signal: AbortSignal.timeout(30_000),
      maxBuffer: 8_000_000,
    });
    return output
      .toString("utf8")
      .split("\n")
      .map((line) => line.split("\t")[1]?.trim() ?? "")
      .filter((ref) => ref.startsWith("refs/heads/"))
      .map((ref) => ref.slice("refs/heads/".length))
      .sort((a, b) => a.localeCompare(b));
  });
}

/**
 * Creates branch `name` on the repository's server at the tip of `baseBranch`, with the person's
 * credential. It fetches only the base's last commit (and no file contents where the server
 * allows), then pushes that commit, which the server already has, under the new name. The push
 * refuses to move a branch that already exists.
 */
export async function createRemoteBranch(
  repoUrl: string,
  credential: RepositoryCredential | null,
  baseBranch: string,
  name: string,
  run: GitRunner = runGit,
  base: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await withServerGit(repoUrl, credential, base, async (dir, env) => {
    const options = { cwd: dir, env, maxBuffer: 1_000_000 };
    await run(["init", "--quiet", "--bare", dir], {
      ...options,
      signal: AbortSignal.timeout(10_000),
    });
    await run(
      [
        ...SERVER_GIT_PROTOCOL,
        "fetch",
        "--quiet",
        "--no-tags",
        "--depth=1",
        "--filter=blob:none",
        "--",
        repoUrl,
        `refs/heads/${baseBranch}`,
      ],
      { ...options, signal: AbortSignal.timeout(120_000) },
    );
    await run(
      [
        ...SERVER_GIT_PROTOCOL,
        "push",
        "--quiet",
        "--no-verify",
        `--force-with-lease=refs/heads/${name}:`,
        "--",
        repoUrl,
        `FETCH_HEAD:refs/heads/${name}`,
      ],
      { ...options, signal: AbortSignal.timeout(60_000) },
    );
  });
}
