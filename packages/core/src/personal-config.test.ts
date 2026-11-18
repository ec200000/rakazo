import { describe, expect, it } from "vitest";
import { DeploymentConfigError, parsePersonalConfig } from "./deployment-config.js";
import {
  PERSONAL_CONFIG_TEMPLATE,
  removeConfigMarketplace,
  upsertConfigMarketplace,
} from "./personal-config-edit.js";

describe("parsePersonalConfig", () => {
  it("reads the server file's format, including a marketplace branch and git keys", () => {
    const config = parsePersonalConfig(`{
      // mine
      "marketplaces": [{ "name": "Team", "url": "https://ado.example/c/p/_git/plugins", "branch": "dev" }],
      "git": { "hosts": { "ado.example": { "token": "secret" } } },
    }`);
    expect(config.marketplaces).toEqual([
      { name: "Team", url: "https://ado.example/c/p/_git/plugins", branch: "dev" },
    ]);
    expect(config.git.hosts["ado.example"]).toEqual({ token: "secret", username: "oauth2" });
  });

  it("treats empty text and the template as an empty config", () => {
    expect(parsePersonalConfig("").mcp).toEqual({});
    expect(parsePersonalConfig(PERSONAL_CONFIG_TEMPLATE).marketplaces).toEqual([]);
  });

  it("refuses the server's environment, files, skill paths and plugin folders", () => {
    expect(() =>
      parsePersonalConfig(`{ "git": { "hosts": { "h": { "token": "{env:DATABASE_URL}" } } } }`),
    ).toThrow(/config\.git\.hosts\.h\.token: \{env:\.\.\.\} works only in the server's config/);
    expect(() =>
      parsePersonalConfig(
        `{ "mcp": { "a": { "type": "remote", "url": "https://x.example/mcp", "headers": { "A": "{file:/etc/passwd}" } } } }`,
      ),
    ).toThrow(DeploymentConfigError);
    expect(() => parsePersonalConfig(`{ "skills": { "s": { "path": "/etc" } } }`)).toThrow(
      /config\.skills\.s: a skill from a path/,
    );
    expect(() => parsePersonalConfig(`{ "plugins": ["/srv/plugins"] }`)).toThrow(
      /config\.plugins\[0\]: a plugin from a folder/,
    );
  });

  it("refuses a bad branch name", () => {
    expect(() =>
      parsePersonalConfig(
        `{ "marketplaces": [{ "name": "T", "url": "https://h.example/r", "branch": "a..b" }] }`,
      ),
    ).toThrow(/branch/);
  });
});

describe("marketplace edits", () => {
  const text = `// keep this comment
{
  "mcp": {}, // and this one
}
`;

  it("adds a marketplace and keeps comments", () => {
    const next = upsertConfigMarketplace(text, {
      name: "Team",
      url: "https://h.example/r",
      branch: "dev",
    });
    expect(next).toContain("// keep this comment");
    expect(next).toContain("// and this one");
    expect(parsePersonalConfig(next).marketplaces).toEqual([
      { name: "Team", url: "https://h.example/r", branch: "dev" },
    ]);
  });

  it("replaces the entry with the same name, e.g. to change its branch", () => {
    let next = upsertConfigMarketplace(text, { name: "Team", url: "https://h.example/r" });
    next = upsertConfigMarketplace(next, { name: "Other", url: "https://h.example/o" });
    next = upsertConfigMarketplace(next, {
      name: "Team",
      url: "https://h.example/r",
      branch: "release",
    });
    expect(parsePersonalConfig(next).marketplaces).toEqual([
      { name: "Team", url: "https://h.example/r", branch: "release" },
      { name: "Other", url: "https://h.example/o" },
    ]);
  });

  it("starts a config for someone who has none, and removes entries by name", () => {
    const created = upsertConfigMarketplace("", { name: "Team", url: "https://h.example/r" });
    expect(parsePersonalConfig(created).marketplaces).toHaveLength(1);
    expect(parsePersonalConfig(removeConfigMarketplace(created, "Team")).marketplaces).toEqual([]);
    expect(removeConfigMarketplace(created, "Missing")).toBe(created);
  });

  it("asks for a syntax error to be fixed first instead of guessing", () => {
    expect(() =>
      upsertConfigMarketplace("{ broken", { name: "T", url: "https://h.example/r" }),
    ).toThrow(/syntax error/);
  });
});
