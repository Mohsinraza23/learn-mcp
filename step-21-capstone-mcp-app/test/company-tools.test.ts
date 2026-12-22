import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE, connectNewUser, connectToCompany, mcpRequest, worker } from "./helpers";

// The company tools from prompt 5, through the whole Worker with real tokens:
// list_my_companies, invite_member and remove_member, and the
// /accept-invitation page. (The settings tools come back on Neon with the
// inventory settings, instruction 4.)

type ToolResult = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
type User = Awaited<ReturnType<typeof connectNewUser>>;

async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args });
  expect(response.status, name).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}
const text = (result: ToolResult) => result.content[0]?.text ?? "";

const setRole = (userId: string, orgId: string, role: string) =>
  env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind(role, userId, orgId).run();
const addMember = (userId: string, orgId: string, role: string) =>
  env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
const roleIn = async (userId: string, orgId: string) =>
  (await env.AUTH_DB.prepare('SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(userId, orgId).first<{ role: string }>())
    ?.role;
const verifyEmail = (email: string) => env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?1').bind(email).run();

// ---- list_my_companies ------------------------------------------------------------

describe("list_my_companies", () => {
  it("lists the user's own companies, marks this connection's, and says how to switch", async () => {
    const user = await connectNewUser();
    const result = await call(user.accessToken, "list_my_companies");
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ companies: [{ role: "owner", current: true }], how_to_switch: expect.stringContaining("reconnect") });
    // It never offers a way to switch from inside this connection.
    expect(JSON.stringify(result)).not.toMatch(/org_id|orgId/);
  });

  it("takes no arguments, so it can't be pointed at another company", async () => {
    const [a, b] = [await connectNewUser(), await connectNewUser()];
    const result = await call(a.accessToken, "list_my_companies", { org_id: b.orgId });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Unknown argument(s)");
  });
});

// ---- Settings ------------------------------------------------------------------------

// ---- Members get 403s ---------------------------------------------------------------

describe("a member (not an admin)", () => {
  it("gets a clear Forbidden (403) from every admin tool, and can still read", async () => {
    const user = await connectNewUser();
    await setRole(user.userId, user.orgId, "member");
    for (const [tool, args] of [
      ["invite_member", { email: "someone@example.test" }],
      ["remove_member", { email: "someone@example.test" }],
      ["list_company_members", {}],
    ] as const) {
      const result = await call(user.accessToken, tool, args);
      expect(result.isError, tool).toBe(true);
      expect(text(result), tool).toContain("Forbidden (403)");
    }
    expect((await call(user.accessToken, "list_my_companies")).structuredContent).toMatchObject({ companies: [{ role: "member", current: true }] });
  });
});

// ---- Invitations and removal, end to end -----------------------------------------

describe("inviting, accepting and removing a member", () => {
  let owner: User;
  let invitee: User;
  let stranger: User;
  let acceptUrl: string;
  let inviteeToken: string;

  beforeAll(async () => {
    [owner, invitee, stranger] = [await connectNewUser(), await connectNewUser(), await connectNewUser()];
  }, 90_000);

  it("invite_member returns a link, and the same open invitation when asked again", async () => {
    const first = await call(owner.accessToken, "invite_member", { email: invitee.email.toUpperCase() });
    expect(first.isError, text(first)).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ email: invitee.email, role: "member", reused: false });
    acceptUrl = (first.structuredContent as { accept_url: string }).accept_url;
    expect(acceptUrl).toMatch(new RegExp(`^${BASE}/accept-invitation\\?id=[A-Za-z0-9_-]+$`));
    expect(text(first)).toContain("sends no email");

    const again = await call(owner.accessToken, "invite_member", { email: invitee.email });
    expect(again.structuredContent).toMatchObject({ accept_url: acceptUrl, reused: true });
  });

  it("only an owner may invite an admin", async () => {
    const admin = await connectNewUser();
    await setRole(admin.userId, admin.orgId, "admin");
    const refused = await call(admin.accessToken, "invite_member", { email: "new-admin@example.test", role: "admin" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("Forbidden (403)");
    expect((await call(admin.accessToken, "invite_member", { email: "new-member@example.test" })).isError).toBeFalsy();
  });

  it("serves the accept page with the same locked-down headers as the sign-in pages", async () => {
    const response = await worker(new Request(acceptUrl));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await response.text()).toContain("Join a company on Stockroom");
  });

  const invitationId = () => new URL(acceptUrl).searchParams.get("id") ?? "";
  const accept = (user: User) => user.browser.call("/api/auth/organization/accept-invitation", { method: "POST", json: { invitationId: invitationId() } });

  it("refuses to accept for a user whose email isn't verified, even the right one", async () => {
    const response = await accept(invitee);
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.data)).toMatch(/verif/i);
    expect(await roleIn(invitee.userId, owner.orgId)).toBeUndefined();
  });

  it("refuses to accept for a signed-in user with another email, verified or not", async () => {
    await verifyEmail(stranger.email);
    const response = await accept(stranger);
    expect(response.status).toBe(403);
    expect(await roleIn(stranger.userId, owner.orgId)).toBeUndefined();
  });

  it("accepts for the invited user once their email is verified", async () => {
    await verifyEmail(invitee.email);
    const response = await accept(invitee);
    expect(response.status, JSON.stringify(response.data)).toBe(200);
    expect(await roleIn(invitee.userId, owner.orgId)).toBe("member");
    // Now a member, so asking to invite them again changes nothing.
    const again = await call(owner.accessToken, "invite_member", { email: invitee.email });
    expect(again.isError).toBe(true);
    expect(text(again)).toContain("already a member");
  });

  it("works in the new company only through a new connection", async () => {
    // The old token still speaks for the invitee's own company.
    const old = await call(invitee.accessToken, "list_my_companies");
    const oldCompanies = (old.structuredContent as { companies: { current: boolean; role: string }[] }).companies;
    expect(oldCompanies).toHaveLength(2);
    expect(oldCompanies.find((c) => c.current)?.role).toBe("owner");

    inviteeToken = await connectToCompany(invitee.browser, owner.orgId);
    const now = await call(inviteeToken, "list_my_companies");
    const current = (now.structuredContent as { companies: { current: boolean; role: string }[] }).companies.find((c) => c.current);
    expect(current?.role).toBe("member");
    // A member of the owner's company: can't run it.
    expect(text(await call(inviteeToken, "list_company_members"))).toContain("Forbidden (403)");
  });

  it("remove_member refuses what it must, with the same answer for nobody and for another company's member", async () => {
    const self = await call(owner.accessToken, "remove_member", { email: owner.email });
    expect(text(self)).toContain("can't remove yourself");

    const nobody = await call(owner.accessToken, "remove_member", { email: "nobody-at-all@example.test" });
    const elsewhere = await call(owner.accessToken, "remove_member", { email: stranger.email });
    expect(nobody.isError && elsewhere.isError).toBe(true);
    expect(text(elsewhere).replace(stranger.email, "<email>")).toBe(text(nobody).replace("nobody-at-all@example.test", "<email>"));
    expect(await roleIn(stranger.userId, stranger.orgId)).toBe("owner");
  });

  it("never removes an owner, and only an owner removes an admin", async () => {
    await addMember(stranger.userId, owner.orgId, "owner");
    expect(text(await call(owner.accessToken, "remove_member", { email: stranger.email }))).toContain("owners can't be removed");

    await setRole(stranger.userId, owner.orgId, "admin");
    await setRole(owner.userId, owner.orgId, "admin");
    const asAdmin = await call(owner.accessToken, "remove_member", { email: stranger.email });
    expect(text(asAdmin)).toContain("Forbidden (403)");
    expect(await roleIn(stranger.userId, owner.orgId)).toBe("admin");

    await setRole(owner.userId, owner.orgId, "owner");
    expect((await call(owner.accessToken, "remove_member", { email: stranger.email })).isError).toBeFalsy();
    expect(await roleIn(stranger.userId, owner.orgId)).toBeUndefined();
  });

  it("removes a member, who loses access on their very next call, and cancels their open invitations", async () => {
    // An open invitation for them, which would otherwise let them back in.
    const invitation = crypto.randomUUID();
    await env.AUTH_DB.prepare(
      `INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId")
       VALUES (?1, ?2, ?3, 'admin', 'pending', ?4, ?5, ?6)`,
    )
      .bind(invitation, owner.orgId, invitee.email, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString(), owner.userId)
      .run();

    expect((await mcpRequest(inviteeToken, "tools/list")).status).toBe(200);
    const removed = await call(owner.accessToken, "remove_member", { email: invitee.email });
    expect(removed.isError, text(removed)).toBeFalsy();
    expect(removed.structuredContent).toEqual({ email: invitee.email, removed_role: "member", canceled_invitations: 1 });

    // Same token, next request: refused, because membership is re-read.
    const next = await mcpRequest(inviteeToken, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(next.status).toBe(403);
    expect(((await next.json()) as { error: { message: string } }).error.message).toContain("no longer a member");
    const status = await env.AUTH_DB.prepare('SELECT "status" FROM "invitation" WHERE "id" = ?1').bind(invitation).first<{ status: string }>();
    expect(status?.status).toBe("canceled");
    // Their own company is untouched.
    expect((await mcpRequest(invitee.accessToken, "tools/list")).status).toBe(200);
  });
});
