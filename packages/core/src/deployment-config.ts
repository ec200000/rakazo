import type { DeploymentConfig } from "@rakazo/contracts";
import { DeploymentConfigSchema } from "@rakazo/contracts";
import JSON5 from "json5";

const PLACEHOLDER = /\{(env|file):([^}]+)\}/g;

export type DeploymentConfigSources = {
  env: Readonly<Record<string, string | undefined>>;
  readFile: (path: string) => string;
};

/** Thrown for a file the operator must fix; the message names the setting at fault. */
export class DeploymentConfigError extends Error {
  override name = "DeploymentConfigError";
}

function substitute(value: unknown, at: string, sources: DeploymentConfigSources): unknown {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER, (_match, kind: string, ref: string) => {
      const key = ref.trim();
      if (kind === "env") {
        const found = sources.env[key];
        if (found === undefined)
          throw new DeploymentConfigError(`${at}: environment variable ${key} is not set`);
        return found;
      }
      if (!key.startsWith("/"))
        throw new DeploymentConfigError(`${at}: {file:${key}} must be an absolute path`);
      try {
        return sources.readFile(key).replace(/\r?\n$/, "");
      } catch {
        throw new DeploymentConfigError(`${at}: could not read ${key}`);
      }
    });
  }
  if (Array.isArray(value))
    return value.map((item, index) => substitute(item, `${at}[${index}]`, sources));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substitute(item, `${at}.${key}`, sources)]),
    );
  return value;
}

function parseJsonc(text: string): unknown {
  try {
    return JSON5.parse(text);
  } catch (error) {
    throw new DeploymentConfigError(
      `not valid JSONC: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function validate(raw: unknown): DeploymentConfig {
  const parsed = DeploymentConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = ["config", ...(issue?.path ?? [])].join(".");
    throw new DeploymentConfigError(`${path}: ${issue?.message ?? "invalid"}`);
  }
  return parsed.data;
}

/** Refuses `{env:}` and `{file:}` anywhere in a person's config, naming where. */
function assertNoPlaceholders(value: unknown, at: string): void {
  if (typeof value === "string") {
    const match = new RegExp(PLACEHOLDER.source).exec(value);
    if (match)
      throw new DeploymentConfigError(
        `${at}: {${match[1]}:...} works only in the server's config file; put the value itself here`,
      );
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) assertNoPlaceholders(item, `${at}[${index}]`);
    return;
  }
  if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value)) assertNoPlaceholders(item, `${at}.${key}`);
}

/**
 * Parses `rakazo.jsonc`: JSON with comments and trailing commas, where any string may hold
 * `{env:NAME}` or `{file:/path}` so credentials stay out of the file itself.
 */
export function parseDeploymentConfig(
  text: string,
  sources: DeploymentConfigSources,
): DeploymentConfig {
  return validate(substitute(parseJsonc(text), "config", sources));
}

/**
 * Parses a person's own config (Settings → My config). The format is the server file's, but it
 * applies to that account only and may not reach the server's environment or disk: no `{env:}`
 * or `{file:}`, no skills from a path and no plugins from a folder. Empty text is an empty config.
 */
export function parsePersonalConfig(text: string): DeploymentConfig {
  if (!text.trim()) return validate({});
  const raw = parseJsonc(text);
  assertNoPlaceholders(raw, "config");
  const config = validate(raw);
  for (const [name, skill] of Object.entries(config.skills))
    if ("path" in skill)
      throw new DeploymentConfigError(
        `config.skills.${name}: a skill from a path works only in the server's config file; give description and content`,
      );
  for (const [index, source] of config.plugins.entries())
    if (source.startsWith("/"))
      throw new DeploymentConfigError(
        `config.plugins[${index}]: a plugin from a folder works only in the server's config file; use an https git URL`,
      );
  return config;
}
