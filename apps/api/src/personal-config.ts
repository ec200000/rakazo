/**
 * A person's own config (Settings → My config): the server file's format, applied to their
 * account only. The text is kept encrypted, since it holds their git tokens and MCP headers.
 * Their git access combines, for each host: their config's `git.hosts`, then the key they
 * connected in Integrations for that server (e.g. Azure DevOps), then the server's file.
 */
import type { AdapterContext } from "@rakazo/adapter-kit";
import type { GitHostCredentials, GitHosts, PluginRepoFetcher } from "@rakazo/adapters";
import {
  allowsGitHost,
  createPluginRepoFetcher,
  gitHostsFromConfig,
  mergeGitHosts,
} from "@rakazo/adapters";
import type { Actor, DeploymentConfig, PersonalConfig } from "@rakazo/contracts";
import { DeploymentConfigError, parsePersonalConfig } from "@rakazo/core";
import { availableInSpace, itemSecretIn } from "@rakazo/db";
import type { DeploymentSyncDeps } from "./deployment-capabilities.js";
import { syncPersonalConfig } from "./deployment-capabilities.js";
import type { RouterDeps } from "./router.js";

export const PERSONAL_CONFIG_SECRET_KIND = "personal-config";

type Deps = Pick<RouterDeps, "prisma" | "secrets" | "deploymentConfig" | "pluginRepoFetcher">;

function context(actor: Actor, operation: string): AdapterContext {
  return {
    operationId: operation,
    traceId: operation,
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: new AbortController().signal,
  };
}

/** Parsed configs by user, kept while their stored row is unchanged. */
const parsed = new Map<string, { secretId: string; config: DeploymentConfig }>();
/** What could not be applied the last time each person saved. */
const lastProblems = new Map<string, string[]>();

async function storedRow(deps: Deps, actor: Actor) {
  return deps.prisma.secret.findFirst({
    where: { userId: actor.userId, spaceId: null, kind: PERSONAL_CONFIG_SECRET_KIND },
    select: { id: true, ciphertext: true, createdAt: true },
    orderBy: { createdAt: "desc" },
  });
}

/** The person's config text as they wrote it, or "" when they have none. */
export async function readPersonalConfig(deps: Deps, actor: Actor): Promise<PersonalConfig> {
  const row = await storedRow(deps, actor);
  if (!row) return { text: "", updatedAt: null, problems: [] };
  const text = await deps.secrets.load(row.ciphertext, row.id);
  return {
    text,
    updatedAt: row.createdAt.toISOString(),
    problems: lastProblems.get(actor.userId) ?? [],
  };
}

/** The person's parsed config; an empty one when they have none or it no longer parses. */
export async function personalConfig(deps: Deps, actor: Actor): Promise<DeploymentConfig> {
  const row = await storedRow(deps, actor);
  if (!row) return parsePersonalConfig("");
  const cached = parsed.get(actor.userId);
  if (cached?.secretId === row.id) return cached.config;
  let config: DeploymentConfig;
  try {
    config = parsePersonalConfig(await deps.secrets.load(row.ciphertext, row.id));
  } catch {
    config = parsePersonalConfig("");
  }
  parsed.set(actor.userId, { secretId: row.id, config });
  return config;
}

/** Hosts of the person's Integrations connections, each with the key they connected. */
async function connectionGitHosts(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  actor: Actor,
): Promise<Map<string, GitHostCredentials>> {
  const installs = await deps.prisma.capabilityInstall.findMany({
    where: { kind: "api", secretId: { not: null }, ...availableInSpace(actor) },
    select: { source: true, secretId: true },
    orderBy: { createdAt: "desc" },
  });
  const hosts = new Map<string, GitHostCredentials>();
  for (const install of installs) {
    let host: string;
    try {
      host = new URL(install.source).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (hosts.has(host) || !install.secretId) continue;
    const row = await deps.prisma.secret.findFirst({
      where: { id: install.secretId, ...itemSecretIn(actor) },
      select: { id: true, ciphertext: true },
    });
    if (!row) continue;
    const key = (await deps.secrets.load(row.ciphertext, row.id)).trim();
    if (!key) continue;
    // "user:token" (Jenkins) or a bare token (an Azure DevOps PAT takes any user name).
    const [username, token] = key.includes(":") ? key.split(/:(.*)/s) : ["oauth2", key];
    hosts.set(host, { username: username || "oauth2", token: token ?? "" });
  }
  return hosts;
}

/** Every git host this person may read plugins and marketplaces from, with their key for it. */
export async function actorGitHosts(deps: Deps, actor: Actor): Promise<GitHosts> {
  const [own, connections] = await Promise.all([
    personalConfig(deps, actor),
    connectionGitHosts(deps, actor),
  ]);
  return mergeGitHosts(
    gitHostsFromConfig(own),
    connections,
    gitHostsFromConfig(deps.deploymentConfig ?? null),
  );
}

/**
 * Reads plugins with this person's git access: through git for the hosts they may read, and
 * through the server's own fetcher (GitHub's API) for anything else.
 */
export async function actorPluginFetcher(deps: Deps, actor: Actor): Promise<PluginRepoFetcher> {
  const hosts = await actorGitHosts(deps, actor);
  const own = createPluginRepoFetcher({ hosts });
  const server = deps.pluginRepoFetcher;
  return (ref, signal) => {
    const host = new URL(ref.gitUrl).hostname.toLowerCase();
    return allowsGitHost(hosts, host) || !server ? own(ref, signal) : server(ref, signal);
  };
}

/**
 * Validates and stores the person's config, then applies it to their account. A config that
 * does not parse is refused with a message naming the setting; one that parses is kept even
 * when part of it (a plugin that could not be read) failed, and those parts are returned.
 */
export async function savePersonalConfig(
  deps: Deps & DeploymentSyncDeps,
  actor: Actor,
  text: string,
): Promise<PersonalConfig> {
  let config: DeploymentConfig;
  try {
    config = parsePersonalConfig(text);
  } catch (error) {
    if (error instanceof DeploymentConfigError) throw error;
    throw new DeploymentConfigError(error instanceof Error ? error.message : String(error));
  }
  const stored = await deps.secrets.put(text, context(actor, "personal-config.save"));
  await deps.prisma.$transaction(async (tx) => {
    const previous = await tx.secret.findMany({
      where: { userId: actor.userId, spaceId: null, kind: PERSONAL_CONFIG_SECRET_KIND },
      select: { id: true },
    });
    await tx.secret.create({
      data: {
        id: stored.id,
        userId: actor.userId,
        spaceId: null,
        kind: PERSONAL_CONFIG_SECRET_KIND,
        ciphertext: stored.ciphertext,
      },
    });
    if (previous.length)
      await tx.secret.deleteMany({ where: { id: { in: previous.map((row) => row.id) } } });
  });
  parsed.set(actor.userId, { secretId: stored.id, config });
  const problems = await syncPersonalConfig(
    deps,
    actor,
    config,
    await actorPluginFetcher(deps, actor),
  );
  lastProblems.set(actor.userId, problems);
  return readPersonalConfig(deps, actor);
}
