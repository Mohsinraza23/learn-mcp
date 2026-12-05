import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { resolveIdentity } from "../src/identity";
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
    expect(tools.result.tools.map((t) => t.name)).toContain("list_notes");

    const legacy = await mcpRequest(accessToken, "tools/call", { name: "list_notes", arguments: {} }, true);
    expect(legacy.status).toBe(200);
  });

  it("refuses a valid token once the user is removed from its company", async () => {
    const { accessToken, userId, orgId } = await connectNewUser();
    expect((await mcpRequest(accessToken, "tools/list")).status).toBe(200);

    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2')
      .bind(userId, orgId)
      .run();

    const response = await mcpRequest(accessToken, "tools/list");
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("no longer a member");
  });
});

// Calls one tool through the whole Worker with a real token, and reads its result.
async function callToolAs(token: string, name: string, args: Record<string, unknown>) {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  const message = (await response.json()) as {
    result: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
  };
  return message.result;
}

describe("per-user notes and roles, through the real Worker", () => {
  it("keeps one signed-in user's note away from another", async () => {
    const alice = await connectNewUser();
    const bob = await connectNewUser();

    const created = await callToolAs(alice.accessToken, "create_note", { title: "Alice only", body: "Private" });
    const id = created.structuredContent?.id as string;
    expect(await env.NOTES.get(`org:${alice.orgId}:user:${alice.userId}:note:${id}`)).not.toBeNull();

    const got = await callToolAs(bob.accessToken, "get_note", { id });
    expect(got.isError).toBe(true);
    expect((await callToolAs(alice.accessToken, "get_note", { id })).isError).toBeFalsy();
  });

  it("lets an owner list their company's members from D1, and refuses a demoted member", async () => {
    const owner = await connectNewUser();

    const listed = await callToolAs(owner.accessToken, "list_company_members", {});
    expect(listed.isError).toBeFalsy();
    expect(listed.structuredContent).toMatchObject({ total: 1, members: [{ userId: owner.userId, role: "owner" }] });

    // Same token, after a demotion: the role is read again on this request.
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3')
      .bind("member", owner.userId, owner.orgId)
      .run();
    const refused = await callToolAs(owner.accessToken, "list_company_members", {});
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("Forbidden (403)");
  });
});

describe("the caller's identity", () => {
  it("takes the company from the token and the role from the membership table on every request", async () => {
    const { userId, orgId } = await connectNewUser();
    const claims = { sub: userId, org_id: orgId };

    // The sign-up created a personal company with this user as owner.
    const first = await resolveIdentity(claims, env.AUTH_DB);
    expect(first).toEqual({ ok: true, identity: { userId, orgId, role: "owner", isAdmin: true } });

    // Demoting them takes effect on the next request, with the same token.
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3')
      .bind("member", userId, orgId)
      .run();
    const demoted = await resolveIdentity(claims, env.AUTH_DB);
    expect(demoted).toEqual({ ok: true, identity: { userId, orgId, role: "member", isAdmin: false } });

    // A stored list of roles counts as the strongest one.
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3')
      .bind("member,admin", userId, orgId)
      .run();
    const promoted = await resolveIdentity(claims, env.AUTH_DB);
    expect(promoted).toMatchObject({ ok: true, identity: { role: "admin", isAdmin: true } });
  });

  it("refuses a token with no company, or a company the user doesn't belong to", async () => {
    const { userId } = await connectNewUser();
    expect(await resolveIdentity({ sub: userId }, env.AUTH_DB)).toMatchObject({ ok: false });
    expect(await resolveIdentity({ sub: userId, org_id: "someone-elses-company" }, env.AUTH_DB)).toMatchObject({
      ok: false,
    });
  });
});
