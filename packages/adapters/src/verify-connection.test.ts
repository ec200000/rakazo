import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { azureDevOpsInstallConfig } from "./azure-devops-preset.js";
import { ConnectionCheckError, verifyApiConnection } from "./installed-connectors.js";
import { jenkinsInstallConfig } from "./jenkins-preset.js";

// A tiny Jenkins and Azure DevOps: /me answers per Authorization header, connectionData too.
let base = "";
const server = createServer((request, response) => {
  const auth = request.headers.authorization ?? "";
  const url = new URL(request.url ?? "/", "http://x");
  const json = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (url.pathname === "/jenkins/me/api/json") {
    if (auth === `Basic ${Buffer.from("alice:good").toString("base64")}`)
      return json(200, { id: "alice", fullName: "Alice" });
    if (auth.includes(Buffer.from("anon:x").toString("base64")))
      return json(200, { id: "anonymous", fullName: "anonymous" });
    return json(401, { message: "Unauthorized" });
  }
  if (url.pathname === "/ado/_apis/connectionData") {
    if (auth === `Basic ${Buffer.from(":pat").toString("base64")}`)
      return json(200, { authenticatedUser: { providerDisplayName: "Bob" } });
    response.writeHead(203, { "content-type": "text/html" });
    return response.end("<html>sign in</html>");
  }
  json(404, {});
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const check = (source: string, config: Record<string, unknown>, credential?: string) =>
  verifyApiConnection({ source, config, credential, allowPrivateEndpoint: true });

describe("verifyApiConnection", () => {
  it("signs in to Jenkins and names the user", async () => {
    await expect(check(`${base}/jenkins`, jenkinsInstallConfig(), "alice:good")).resolves.toEqual({
      user: "Alice",
    });
  });

  it("refuses a wrong key, an anonymous answer and a wrong address", async () => {
    await expect(check(`${base}/jenkins`, jenkinsInstallConfig(), "alice:bad")).rejects.toThrow(
      /rejected this key \(HTTP 401\)/,
    );
    await expect(check(`${base}/jenkins`, jenkinsInstallConfig(), "anon:x")).rejects.toThrow(
      /anonymous/,
    );
    await expect(check(`${base}/nowhere`, jenkinsInstallConfig(), "alice:good")).rejects.toThrow(
      /HTTP 404/,
    );
  });

  it("treats Azure DevOps' sign-in page as a rejected key", async () => {
    const config = azureDevOpsInstallConfig("7.1");
    await expect(check(`${base}/ado`, config, "pat")).resolves.toEqual({ user: "Bob" });
    await expect(check(`${base}/ado`, config, "wrong")).rejects.toThrow(ConnectionCheckError);
    await expect(check(`${base}/ado`, config, "wrong")).rejects.toThrow(/sign-in page/);
  });

  it("reports a server it cannot reach", async () => {
    await expect(
      check("http://127.0.0.1:1/jenkins", jenkinsInstallConfig(), "alice:good"),
    ).rejects.toThrow(/Could not reach 127\.0\.0\.1:1/);
  });

  it("skips connections without a sign-in operation", async () => {
    await expect(
      check(`${base}/x`, {
        auth: { type: "none" },
        headers: {},
        operations: [
          {
            id: "list",
            name: "list",
            description: "List",
            method: "GET",
            path: "/list",
            readOnly: true,
            inputSchema: { type: "object", properties: {} },
            fixedQuery: {},
          },
        ],
      }),
    ).resolves.toBeNull();
  });
});
