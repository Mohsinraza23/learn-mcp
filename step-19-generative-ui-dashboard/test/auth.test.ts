import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { resolveTenant } from "../src/tenant";
import { BASE, connectNewUser, mcpRequest, RESOURCE, worker } from "./helpers";

// These tests go through the whole Worker, as Claude or ChatGPT would. The
// OAuth client they use is in helpers.ts.

// ---- The tests ------------------------------------------------------------

describe("the token check on /mcp", () => {
  it("answers a request with no token with 401 and points to the discovery document", async () => {
    const response = await mcpRequest(undefined, "tools/list");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource`);

    // And that document names this server and its authorization server.
    const metadata = await worker(new Request(`${BASE}/.well-known/oauth-protected-resource`));
    expect(await metadata.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [`${BASE}/api/auth`] });
  });

  it("refuses a token that is not a valid JWT from this server", async () => {
    const response = await mcpRequest("not-a-real-token", "tools/list");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  it("refuses a token that was not issued for this /mcp", async () => {
    const { accessToken } = await connectNewUser({ withResource: false });
    const response = await mcpRequest(accessToken, "tools/list");
    expect(response.status).toBe(401);
  });

  it("lets a CORS preflight through without a token", async () => {
    const response = await worker(
      new Request(RESOURCE, {
        method: "OPTIONS",
        headers: { Host: "localhost", Origin: "http://localhost:8787", "Access-Control-Request-Method": "POST" },
      }),
    );
    expect(response.status).not.toBe(401);
  });

  it("serves a signed-in user's request, on both protocol versions", async () => {
    const { accessToken } = await connectNewUser();

    const modern = await mcpRequest(accessToken, "tools/list");
    expect(modern.status).toBe(200);
    const tools = (await modern.json()) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((t) => t.name)).toContain("list_company_members");

    const legacy = await mcpRequest(accessToken, "tools/call", { name: "list_company_members", arguments: {} }, true);
    expect(legacy.status).toBe(200);
  });

});

// The removed member, the demoted admin and a tool argument naming another
// company are in tenant.test.ts, with the rest of the tenant context's tests.

describe("the tenant context", () => {
  it("takes the company from the token and the role from the membership table on every request", async () => {
    const { userId, orgId } = await connectNewUser();
    const claims = { sub: userId, org_id: orgId };

    // The sign-up created a personal company with this user as owner.
    const first = await resolveTenant(claims, env.AUTH_DB, { requestId: "req-1" });
    expect(first).toEqual({ ok: true, tenant: { userId, orgId, role: "owner", tier: "shared", databaseBinding: null, requestId: "req-1" } });

    // Demoting them takes effect on the next request, with the same token.
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3')
      .bind("member", userId, orgId)
      .run();
    const demoted = await resolveTenant(claims, env.AUTH_DB, { requestId: "req-2" });
    expect(demoted).toEqual({ ok: true, tenant: { userId, orgId, role: "member", tier: "shared", databaseBinding: null, requestId: "req-2" } });

    // A stored list of roles counts as the strongest one.
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3')
      .bind("member,admin", userId, orgId)
      .run();
    const promoted = await resolveTenant(claims, env.AUTH_DB);
    expect(promoted).toMatchObject({ ok: true, tenant: { role: "admin" } });
  });

  it("refuses a token with no company, or a company the user doesn't belong to", async () => {
    const { userId } = await connectNewUser();
    expect(await resolveTenant({ sub: userId }, env.AUTH_DB)).toMatchObject({ ok: false });
    expect(await resolveTenant({ sub: userId, org_id: "someone-elses-company" }, env.AUTH_DB)).toMatchObject({
      ok: false,
    });
  });
});
