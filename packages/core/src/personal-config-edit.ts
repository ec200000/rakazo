/**
 * Small edits to a person's config text (Settings → My config) that keep their comments and
 * layout: the marketplace list the Skills page saves to and removes from.
 */
import type { DeploymentMarketplace } from "@rakazo/contracts";
// The ES module build, which the server bundle includes (scripts/build-server.mjs).
import type { ParseError } from "jsonc-parser/lib/esm/main.js";
import { applyEdits, findNodeAtLocation, modify, parseTree } from "jsonc-parser/lib/esm/main.js";
import { DeploymentConfigError } from "./deployment-config.js";

const FORMAT = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } };

function marketplaceNodes(text: string) {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (!root || errors.length)
    throw new DeploymentConfigError(
      "My config has a syntax error; fix it in Settings → My config first",
    );
  const list = findNodeAtLocation(root, ["marketplaces"]);
  return { list, entries: list?.type === "array" ? (list.children ?? []) : [] };
}

function entryField(node: ReturnType<typeof marketplaceNodes>["entries"][number], key: string) {
  const field = findNodeAtLocation(node, [key]);
  return typeof field?.value === "string" ? field.value : undefined;
}

/** Adds a marketplace, or replaces the one with the same name or repository URL. */
export function upsertConfigMarketplace(text: string, entry: DeploymentMarketplace): string {
  const value = {
    name: entry.name,
    url: entry.url,
    ...(entry.branch ? { branch: entry.branch } : {}),
  };
  if (!text.trim()) return `${JSON.stringify({ marketplaces: [value] }, null, 2)}\n`;
  const { list, entries } = marketplaceNodes(text);
  if (!list) return applyEdits(text, modify(text, ["marketplaces"], [value], FORMAT));
  const index = entries.findIndex(
    (node) => entryField(node, "name") === entry.name || entryField(node, "url") === entry.url,
  );
  if (index >= 0) return applyEdits(text, modify(text, ["marketplaces", index], value, FORMAT));
  return applyEdits(
    text,
    modify(text, ["marketplaces", entries.length], value, { ...FORMAT, isArrayInsertion: true }),
  );
}

/** Removes the marketplace with this name; the text is unchanged when there is none. */
export function removeConfigMarketplace(text: string, name: string): string {
  if (!text.trim()) return text;
  const { entries } = marketplaceNodes(text);
  const index = entries.findIndex((node) => entryField(node, "name") === name);
  if (index < 0) return text;
  return applyEdits(text, modify(text, ["marketplaces", index], undefined, FORMAT));
}

/** What a new person's config starts with: every section, commented, ready to fill in. */
export const PERSONAL_CONFIG_TEMPLATE = `// My config: MCP servers, skills, plugins, marketplaces and git keys for your account only.
// Same format as the server's rakazo.jsonc. Saving applies it; your bots pick it up on their next run.
{
  // "mcp": {
  //   "my-server": { "type": "remote", "url": "https://mcp.internal.example/mcp", "headers": { "Authorization": "Bearer ..." } }
  // },
  // "skills": {
  //   "deploy-runbook": { "description": "How we deploy. Use when asked to deploy.", "content": "1. ..." }
  // },
  // Plugins from git: @branch and #folder work.
  // "plugins": ["https://ado.internal.example/tfs/DefaultCollection/Team/_git/agent-plugins@main#k8s"],
  // Marketplaces shown in Skills; "branch" picks the branch (default: the repository's).
  // "marketplaces": [
  //   { "name": "Team", "url": "https://ado.internal.example/tfs/DefaultCollection/Team/_git/agent-plugins", "branch": "main" }
  // ],
  // "defaultMarketplaces": false,
  // Git servers you read plugins and marketplaces from, with your own token.
  // Your Integrations keys (e.g. Azure DevOps) are used for their server automatically.
  // "git": { "hosts": { "git.internal.example": { "token": "..." } } }
}
`;
