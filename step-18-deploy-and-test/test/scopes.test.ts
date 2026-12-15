import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/config";
import { isToolName, STOCKROOM_SCOPES, TOOL_SCOPES } from "../src/scopes";
import { askMcp, BASE, connectNewUser, RESOURCE } from "./helpers";

// SECURITY.md R5 and R6: a token does only what the user ticked. Every request
// here goes through the whole Worker with a real token from its own sign-in.

const OIDC = "openid profile email offline_access";
const challengeOf = (response: Response) => response.headers.get("WWW-Authenticate") ?? "";
type Body = { error?: { message: string }; result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] } };

async function callTool(token: string, name: string, args: Record<string, unknown> = {}, legacy = false) {
  return askMcp(token, "tools/call", { name, arguments: args }, legacy);
}

describe("what a client is told to ask for", () => {
  it("gets the three scopes in the 401 and in the discovery document", async () => {
    const response = await askMcp(undefined, "tools/list");
    expect(response.status).toBe(401);
    expect(challengeOf(response)).toContain(`scope="${STOCKROOM_SCOPES.join(" ")}"`);

    const url = /resource_metadata="([^"]+)"/.exec(challengeOf(response))?.[1] ?? "";
    const { exports } = await import("cloudflare:workers");
    const metadata = (await (await exports.default.fetch(new Request(url))).json()) as { scopes_supported: string[]; resource: string };
    expect(metadata.resource).toBe(RESOURCE);
    expect(metadata.scopes_supported).toEqual([...STOCKROOM_SCOPES]);
  });
});

describe("a token with no Stockroom scope", () => {
  it("is refused by every tool the server offers, with a 403 that names the scope", async () => {
    const user = await connectNewUser({ accept: OIDC });
    // Listing the tools needs no scope: it shows no company data.
    const list = (await (await askMcp(user.accessToken, "tools/list")).json()) as Body;
    const names = (list.result?.tools ?? []).map((t) => t.name);
    expect(names.length).toBe(Object.keys(TOOL_SCOPES).length);
    for (const name of names) {
      if (!isToolName(name)) throw new Error(`${name} has no scope in TOOL_SCOPES.`);
      const response = await callTool(user.accessToken, name);
      expect(response.status, name).toBe(403);
      expect(challengeOf(response), name).toContain('error="insufficient_scope"');
      expect(challengeOf(response), name).toContain(`scope="${TOOL_SCOPES[name]}"`);
      expect(challengeOf(response), name).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource`);
    }
  });

  it("is refused by the Tasks, Events and Skills methods too, which requireScopes doesn't cover", async () => {
    const user = await connectNewUser({ accept: OIDC });
    const taskId = crypto.randomUUID();
    for (const [method, params, scope] of [
      ["tasks/get", { taskId }, "stockroom:read"],
      ["tasks/update", { taskId, inputResponses: {} }, "stockroom:write"],
      ["tasks/cancel", { taskId }, "stockroom:write"],
      ["events/list", {}, "stockroom:read"],
      ["events/poll", { name: "order.created" }, "stockroom:read"],
      ["events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "https://example.com/hook", secret: "x" } }, "stockroom:write"],
      ["skills/list", {}, "stockroom:read"],
      ["skills/get", { uri: "skill://monthly-sales-review/SKILL.md" }, "stockroom:read"],
      ["resources/read", { uri: "skill://monthly-sales-review/SKILL.md" }, "stockroom:read"],
    ] as const) {
      const response = await askMcp(user.accessToken, method, params);
      expect(response.status, method).toBe(403);
      expect(challengeOf(response), method).toContain(`scope="${scope}"`);
    }
  });
});

describe("a read-only token", () => {
  it("reads, and can't write or run the company, though its user is the owner", async () => {
    const user = await connectNewUser({ accept: `${OIDC} stockroom:read` });
    for (const legacy of [false, true]) {
      expect((await callTool(user.accessToken, "list_my_companies", {}, legacy)).status).toBe(200);
      const write = await callTool(user.accessToken, "create_order", {}, legacy);
      expect(write.status).toBe(403);
      expect(challengeOf(write)).toContain('scope="stockroom:write"');
      const admin = await callTool(user.accessToken, "remove_member", { email: "x@example.test" }, legacy);
      expect(admin.status).toBe(403);
      expect(challengeOf(admin)).toContain('scope="stockroom:admin"');
    }
  });

  it("can't hide a method it may not use behind another one in a batch", async () => {
    const user = await connectNewUser({ accept: OIDC });
    const { exports } = await import("cloudflare:workers");
    const response = await exports.default.fetch(
      new Request(RESOURCE, {
        method: "POST",
        headers: { Authorization: `Bearer ${user.accessToken}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25" },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { jsonrpc: "2.0", id: 2, method: "events/list" },
        ]),
      }),
    );
    expect(response.status).toBe(403);
  });
});

describe("the admin scope without the admin role", () => {
  it("is not enough: the role is read from the database", async () => {
    const user = await connectNewUser();
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1`).bind(user.userId).run();
    for (const [name, args] of [
      ["list_company_members", {}],
      ["list_audit_log", {}],
      ["remove_member", { email: "x@example.test" }],
      ["bulk_import_orders", { csv: "x" }],
    ] as const) {
      const response = await callTool(user.accessToken, name, args);
      expect(response.status, name).toBe(200);
      const body = (await response.json()) as Body;
      expect(body.result?.isError, name).toBe(true);
      expect(body.result?.content?.[0]?.text, name).toContain("Forbidden (403)");
    }
  });
});

describe("the access token", () => {
  // Signed with this server's REAL key, so the signature is good and only the
  // claim named is wrong. The untouched copy is accepted, which shows that.
  it("must come from this issuer, be meant for this server, and not have expired", async () => {
    const { accessToken } = await connectNewUser();
    const claims = JSON.parse(atob((accessToken.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
    const auth = createAuth({ database: env.AUTH_DB, secret: env.BETTER_AUTH_SECRET, baseURL: env.BETTER_AUTH_URL });
    const status = async (changes: Record<string, unknown>) => {
      const { token } = await auth.api.signJWT({ body: { payload: { ...claims, ...changes } } });
      return (await askMcp(token, "tools/list")).status;
    };
    const now = Math.floor(Date.now() / 1000);
    expect(await status({})).toBe(200);
    expect(await status({ iss: "https://other.example/api/auth" }), "issuer").toBe(401);
    expect(await status({ aud: "https://learn-mcp-step-15.example/mcp" }), "audience").toBe(401);
    expect(await status({ iat: now - 7200, exp: now - 3600 }), "expiry").toBe(401);
  });

  it("never reaches a handler: nothing in src passes it on", async () => {
    const { toAuthInfo } = await import("../src/tenant");
    const { unusedCompanyDeps } = await import("./fakes");
    const info = toAuthInfo({ scope: "stockroom:read" }, { orgId: "o", userId: "u", role: "member", tier: "shared", databaseBinding: null, requestId: "r" }, RESOURCE, unusedCompanyDeps.call);
    expect(info.token).toBe("");
  });
});
