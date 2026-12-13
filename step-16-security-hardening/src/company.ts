import type { Auth } from "./auth/config";
import { ACCEPT_INVITATION_PAGE } from "./auth/config";
import { type Role, type TenantContext, toRole } from "./tenant";

// Companies, members and invitations, for the company tools (TENANCY.md,
// section 5, rows 11 and 13).
//
// Better Auth's organization plugin has endpoints for inviting and removing
// members, but they expect a signed-in browser session, and an MCP call
// carries the connector's OAuth access token instead. So these functions
// write through Better Auth's own database adapter (the same tables and rules
// it uses), inside the tenant context:
// - the company is always tenant.orgId, never an argument;
// - the tool has already checked the caller's role (resolved from D1 on this
//   request), and the rules below that depend on it are checked here again.
// Accepting an invitation is different: the invitee does that on a signed-in
// page of this server (/accept-invitation), through the plugin's own endpoint.

export interface MyCompany {
  orgId: string;
  name: string;
  role: Role;
}

export type InviteOutcome =
  | { ok: true; invitationId: string; email: string; role: "member" | "admin"; expiresAt: string; acceptUrl: string; reused: boolean }
  | { ok: false; reason: "already_member" | "forbidden_role" };

export type RemoveOutcome =
  | { ok: true; userId: string; email: string; removedRole: Role; canceledInvitations: number }
  | { ok: false; reason: "not_found" | "self" | "owner" | "forbidden_admin" };

export interface CompanyDirectory {
  // Every company this user belongs to, oldest membership first.
  myCompanies(userId: string): Promise<MyCompany[]>;
  invite(tenant: TenantContext, invitee: { email: string; role: "member" | "admin" }): Promise<InviteOutcome>;
  remove(tenant: TenantContext, email: string): Promise<RemoveOutcome>;
  // The same rules as invite and remove, changing nothing (step 16): what the
  // confirmation question says is worked out here, and checked again when the
  // change is made.
  checkInvite(tenant: TenantContext, invitee: { email: string; role: "member" | "admin" }): Promise<InviteCheck>;
  checkRemoval(tenant: TenantContext, email: string): Promise<RemovalCheck>;
}

export type InviteCheck = { ok: true; email: string; alreadyOpen: boolean } | Extract<InviteOutcome, { ok: false }>;
export type RemovalCheck = { ok: true; userId: string; membershipId: string; email: string; role: Role; openInvitations: number } | Extract<RemoveOutcome, { ok: false }>;

// How long an invitation stays open: Better Auth's default, 48 hours.
export const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;

type MemberRow = { id: string; userId: string; organizationId: string; role: string };
type InvitationRow = { id: string; email: string; role: string | null; status: string; expiresAt: Date | string };

export function betterAuthDirectory(getAuth: () => Auth, db: D1Database, baseURL: string): CompanyDirectory {
  const adapter = async () => (await getAuth().$context).adapter;
  const acceptUrl = (id: string) => `${baseURL}${ACCEPT_INVITATION_PAGE}?id=${encodeURIComponent(id)}`;

  // The user with this email, if any. Better Auth stores emails in lower case.
  async function userIdByEmail(email: string): Promise<string | undefined> {
    const user = await (await adapter()).findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: email }] });
    return user?.id;
  }

  // That user's membership in the caller's company, and in no other.
  async function memberOf(tenant: TenantContext, userId: string): Promise<MemberRow | null> {
    return (await adapter()).findOne<MemberRow>({
      model: "member",
      where: [
        { field: "organizationId", value: tenant.orgId },
        { field: "userId", value: userId },
      ],
    });
  }

  async function pendingInvitations(tenant: TenantContext, email: string): Promise<InvitationRow[]> {
    return (await adapter()).findMany<InvitationRow>({
      model: "invitation",
      where: [
        { field: "organizationId", value: tenant.orgId },
        { field: "email", value: email },
        { field: "status", value: "pending" },
      ],
    });
  }

  async function openInvitation(tenant: TenantContext, email: string, role: string): Promise<InvitationRow | undefined> {
    const now = Date.now();
    return (await pendingInvitations(tenant, email)).find(
      (invitation) => new Date(invitation.expiresAt).getTime() > now && (invitation.role ?? "member") === role,
    );
  }

  async function checkInvite(tenant: TenantContext, { email: rawEmail, role }: { email: string; role: "member" | "admin" }): Promise<InviteCheck> {
    const email = rawEmail.trim().toLowerCase();
    // Only an owner may make someone an admin; admins may invite members.
    if (role === "admin" && tenant.role !== "owner") return { ok: false, reason: "forbidden_role" };
    const existingUser = await userIdByEmail(email);
    if (existingUser && (await memberOf(tenant, existingUser))) return { ok: false, reason: "already_member" };
    return { ok: true, email, alreadyOpen: (await openInvitation(tenant, email, role)) !== undefined };
  }

  async function checkRemoval(tenant: TenantContext, rawEmail: string): Promise<RemovalCheck> {
    const email = rawEmail.trim().toLowerCase();
    // "Not found" reads the same whether nobody has this email or they
    // belong only to another company: this lookup never leaves tenant.orgId.
    const userId = await userIdByEmail(email);
    const member = userId ? await memberOf(tenant, userId) : null;
    if (!userId || !member) return { ok: false, reason: "not_found" };
    if (userId === tenant.userId) return { ok: false, reason: "self" };
    const role = toRole(member.role);
    if (role === "owner") return { ok: false, reason: "owner" };
    if (role === "admin" && tenant.role !== "owner") return { ok: false, reason: "forbidden_admin" };
    return { ok: true, userId, membershipId: member.id, email, role, openInvitations: (await pendingInvitations(tenant, email)).length };
  }

  return {
    checkInvite,
    checkRemoval,

    async myCompanies(userId) {
      const { results } = await db
        .prepare(
          `SELECT o."id" AS orgId, o."name" AS name, m."role" AS role
           FROM "member" AS m JOIN "organization" AS o ON o."id" = m."organizationId"
           WHERE m."userId" = ?1
           ORDER BY m."createdAt", m."id"
           LIMIT 100`,
        )
        .bind(userId)
        .all<{ orgId: string; name: string; role: string }>();
      return results.map((row) => ({ ...row, role: toRole(row.role) }));
    },

    async invite(tenant, invitee) {
      const check = await checkInvite(tenant, invitee);
      if (!check.ok) return check;
      const { email } = check;
      const { role } = invitee;

      // The same open invitation again, rather than a second one, so asking
      // twice is harmless (the tool is marked idempotent).
      const now = Date.now();
      const open = await openInvitation(tenant, email, role);
      if (open) {
        return {
          ok: true,
          invitationId: open.id,
          email,
          role,
          expiresAt: new Date(open.expiresAt).toISOString(),
          acceptUrl: acceptUrl(open.id),
          reused: true,
        };
      }

      const expiresAt = new Date(now + INVITATION_TTL_MS);
      const created = await (await adapter()).create<Record<string, unknown>, { id: string }>({
        model: "invitation",
        data: {
          organizationId: tenant.orgId,
          email,
          role,
          status: "pending",
          expiresAt,
          createdAt: new Date(now),
          inviterId: tenant.userId,
        },
      });
      return { ok: true, invitationId: created.id, email, role, expiresAt: expiresAt.toISOString(), acceptUrl: acceptUrl(created.id), reused: false };
    },

    async remove(tenant, rawEmail) {
      const check = await checkRemoval(tenant, rawEmail);
      if (!check.ok) return check;
      const { userId, email, role: removedRole } = check;

      const store = await adapter();
      // By the membership's own ID, which was found inside tenant.orgId.
      await store.delete({ model: "member", where: [{ field: "id", value: check.membershipId }] });
      // An open invitation would let them straight back in, so it goes too.
      const invitations = await pendingInvitations(tenant, email);
      for (const invitation of invitations) {
        await store.update({ model: "invitation", where: [{ field: "id", value: invitation.id }], update: { status: "canceled" } });
      }
      // Their access ends on their next call: resolveTenant re-reads the
      // membership on every request and now finds none (a 403).
      return { ok: true, userId, email, removedRole, canceledInvitations: invitations.length };
    },
  };
}
