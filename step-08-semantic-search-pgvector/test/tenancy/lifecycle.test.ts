import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorizeQuery, connectNewUser, connectToCompany, mcpRequest, pkce, registerClient, signedQueryOf } from "../helpers";
import { call, type Company, DIRECTIONS, expectNothingOf, setUpCompanies, tearDownCompanies } from "./companies";

// The cross-tenant suite, part two: the company a token speaks for can't be
// switched to one the user doesn't belong to, and a removed member's access
// ends on their next call. Both directions, as in cross-tenant.test.ts.

const companies: Partial<Record<"a" | "b", Company>> = {};
const get = (key: "a" | "b"): Company => {
  const company = companies[key];
  if (!company) throw new Error("setUpCompanies did not run");
  return company;
};

beforeAll(async () => {
  Object.assign(companies, await setUpCompanies());
}, 180_000);

afterAll(async () => {
  await tearDownCompanies(companies.a, companies.b);
}, 120_000);

describe.each(DIRECTIONS)("%s", (_name, selfKey, otherKey) => {
  const self = () => get(selfKey);
  const other = () => get(otherKey);

  // ---- Switching to a company the user doesn't belong to -------------------------

  it("the user can't make the other company active in their session", async () => {
    const response = await self().user.browser.call("/api/auth/organization/set-active", {
      method: "POST",
      json: { organizationId: other().orgId },
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    const session = await self().user.browser.call("/api/auth/get-session");
    expect(session.data.session.activeOrganizationId ?? null).not.toBe(other().orgId);
  });

  it("connecting again can only ever give a token for the user's own company", async () => {
    // A fresh authorization, with the other company forced as active as far as
    // the browser can: the set-active is refused, consent is for its own
    // company, and the new token speaks for that company only.
    const browser = self().user.browser;
    const registered = await registerClient(browser);
    const clientId: string = registered.data.client_id;
    const { verifier, challenge } = await pkce();
    const authorize = await browser.call(`/api/auth/oauth2/authorize?${authorizeQuery(clientId, challenge, { organization_id: other().orgId, org_id: other().orgId })}`);
    const next: string = authorize.location ?? authorize.data.url;
    // One company only, so it goes straight to consent: no choose-a-company step.
    expect(new URL(next, "http://localhost").pathname).toBe("/consent");
    await browser.call("/api/auth/organization/set-active", { method: "POST", json: { organizationId: other().orgId } });
    const consent = await browser.call("/api/auth/oauth2/consent", { method: "POST", json: { accept: true, oauth_query: signedQueryOf(next) } });
    const code = new URL(consent.data.url).searchParams.get("code") ?? "";
    const token = await browser.call("/api/auth/oauth2/token", {
      method: "POST",
      form: { grant_type: "authorization_code", code, redirect_uri: "http://localhost:9999/callback", client_id: clientId, code_verifier: verifier, resource: "http://localhost:8787/mcp" },
    });
    expect(token.status).toBe(200);
    const accessToken = token.data.access_token as string;
    const claims = JSON.parse(atob((accessToken.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/"))) as { org_id?: string };
    expect(claims.org_id).toBe(self().orgId);

    const listed = await call(accessToken, "list_my_companies");
    expect(listed.structuredContent).toMatchObject({ companies: [{ current: true }] });
    expect((listed.structuredContent as { companies: unknown[] }).companies).toHaveLength(1);
    expectNothingOf(other(), listed, "list_my_companies");
    expectNothingOf(other(), await call(accessToken, "list_orders", { limit: 50 }), "list_orders after reconnecting");
  });

  it("the choose-a-company flow refuses a company the user isn't in", async () => {
    // A user with two companies of their own, who tries to pick the other one.
    const user = await connectNewUser();
    const second = await user.browser.call("/api/auth/organization/create", { method: "POST", json: { name: "Second company", slug: `second-${crypto.randomUUID()}` } });
    expect(second.status).toBe(200);
    // The real flow, with the other company's ID instead of one of theirs:
    // set-active fails, so connectToCompany fails before any token is issued.
    await expect(connectToCompany(user.browser, other().orgId)).rejects.toThrow();
    // While picking one of their own works.
    const token = await connectToCompany(user.browser, second.data.id as string);
    expect((await call(token, "list_my_companies")).structuredContent).toMatchObject({ current: "Second company" });
  });

  // ---- Access after removal ---------------------------------------------------------

  it("a member removed from the other company loses it on their very next call, and keeps nothing of it", async () => {
    // Someone who belongs to their own company and was a member of the other.
    const member = await connectNewUser();
    await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, \'member\', ?4)')
      .bind(crypto.randomUUID(), other().orgId, member.userId, new Date().toISOString())
      .run();
    const theirToken = await connectToCompany(member.browser, other().orgId);

    // Positive control: while a member, they read the other company's data.
    const before = await call(theirToken, "list_orders", { limit: 50 });
    expect(JSON.stringify(before)).toContain(other().markers[0]);

    const removed = await call(other().user.accessToken, "remove_member", { email: member.email });
    expect(removed.isError, removed.content[0]?.text).toBeFalsy();

    // Same token, next call, every kind of request: refused.
    for (const [method, params] of [
      ["tools/list", {}],
      ["tools/call", { name: "list_orders", arguments: {} }],
      ["tools/call", { name: "get_company_settings", arguments: {} }],
      ["tools/call", { name: "list_my_companies", arguments: {} }],
    ] as const) {
      const response = await mcpRequest(theirToken, method, params);
      expect(response.status, method).toBe(403);
      const body = await response.text();
      expect(body, method).toContain("no longer a member");
      expectNothingOf(other(), body, `${method} after removal`);
    }

    // Their own company still works, and shows nothing of the one they left.
    const own = await call(member.accessToken, "list_my_companies");
    expect((own.structuredContent as { companies: unknown[] }).companies).toHaveLength(1);
    expectNothingOf(other(), own, "list_my_companies after removal");
    expectNothingOf(other(), await call(member.accessToken, "get_company_settings"), "own settings after removal");

    // And they can't reconnect to it.
    await expect(connectToCompany(member.browser, other().orgId)).rejects.toThrow();
  }, 120_000);

  it("a removed member can't rejoin through an old invitation", async () => {
    const member = await connectNewUser();
    const invited = await call(other().user.accessToken, "invite_member", { email: member.email });
    const invitationId = new URL((invited.structuredContent as { accept_url: string }).accept_url).searchParams.get("id") ?? "";
    await env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?1').bind(member.userId).run();
    expect((await member.browser.call("/api/auth/organization/accept-invitation", { method: "POST", json: { invitationId } })).status).toBe(200);

    // A second open invitation for them, then removal cancels it.
    await env.AUTH_DB.prepare(
      `INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId")
       VALUES (?1, ?2, ?3, 'member', 'pending', ?4, ?5, ?6)`,
    )
      .bind(`spare-${crypto.randomUUID()}`, other().orgId, member.email, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString(), other().user.userId)
      .run();
    const removed = await call(other().user.accessToken, "remove_member", { email: member.email });
    expect(removed.structuredContent).toMatchObject({ canceled_invitations: 1 });

    const spare = await env.AUTH_DB.prepare('SELECT "id" FROM "invitation" WHERE "organizationId" = ?1 AND "email" = ?2 AND "id" LIKE \'spare-%\'')
      .bind(other().orgId, member.email)
      .first<{ id: string }>();
    for (const id of [invitationId, spare?.id ?? ""]) {
      const retry = await member.browser.call("/api/auth/organization/accept-invitation", { method: "POST", json: { invitationId: id } });
      expect(retry.status, id).toBeGreaterThanOrEqual(400);
    }
    const role = await env.AUTH_DB.prepare('SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(member.userId, other().orgId).first();
    expect(role).toBeNull();
  }, 120_000);
});
