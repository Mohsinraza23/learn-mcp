import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { CompanyDirectory } from "./company";
import { recoverable, toolError, TRY_AGAIN } from "./errors";
import { scopeFor } from "./scopes";
import { rateLimited } from "./rate-limit";
import type { ListMembers } from "./members";
import { type AuditPosition, readAudit, type CallRecorder } from "./audit";
import { type Confirm, CONFIRM_NOTE, confirmationToken, oneLine, quoted } from "./confirm";
import { isAdmin, type TenantContext } from "./tenant";
import type { TenantDatabase } from "./tenant-router";
import type { UserStateApi } from "./user-state";
import type { ApprovalRuns } from "./inventory/approval";

// Annotations tell the host what a tool can change, so it knows when to ask the
// user first. All of these act only on this server's own stores (openWorld
// false).
export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
// Changes settings in place; the same call twice leaves the same result.
export const UPDATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Adds an invitation; asking again returns the same open one.
const ADDITIVE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Takes someone's access away: a host should confirm with the user first.
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

// The 403-style refusal every admin-only tool gives a member. It names the
// rule, so the model tells the user instead of retrying.
export function forbidden(action: string): ReturnType<typeof toolError> {
  return toolError(
    `Forbidden (403): only an owner or admin of this company can ${action}, and you are a member. Calling again won't help: tell the user to ask one of their company's admins.`,
  );
}

// Strict inputs throughout: an argument a tool doesn't have, such as an
// org_id naming another company, is refused, not quietly dropped.
export function strict<S extends z.ZodRawShape>(tool: string, shape: S, takes: string) {
  return z.strictObject(shape, {
    error: (issue: { code: string; keys?: string[] }) =>
      issue.code === "unrecognized_keys"
        ? `Unknown argument(s): ${(issue.keys ?? []).join(", ")}. ${tool} takes ${takes}, and always acts on the company you connected to.`
        : undefined,
  });
}

// What the tool handlers may use for one request.
export interface ToolDeps {
  // The request's tenant context: orgId (the company chosen when they
  // connected), userId, their current role, the company's tier and the
  // request ID. Resolved once per request from the verified token and the
  // membership table (src/tenant.ts), never from tool arguments, so a handler
  // can trust it. Every tool, resource and prompt handler gets this one.
  tenant: TenantContext;
  // Reads a page of a company's members (from D1). Only list_company_members
  // uses it, and only for the caller's own company.
  listMembers: ListMembers;
  // Neon Postgres, through Hyperdrive and the tenant router. The tools
  // reach it only with database.forTenant(tenant, ...), which picks the
  // company's database (shared or its own: the tools can't tell which) and
  // sets tenant.orgId as the company for row-level security inside each
  // transaction.
  database: TenantDatabase;
  // Memberships and invitations, through Better Auth's database adapter.
  directory: CompanyDirectory;
  // The signed-in user's own UserState Durable Object (step 11), named
  // org:<orgId>:user:<userId> from this tenant context: their write rate
  // limit, and their purchase-order draft. Every write tool calls takeToken() first.
  userState: UserStateApi;
  // Writes this request's log lines and audit rows (step 16, src/audit.ts).
  // recoverable() uses it; a tool never needs to.
  call: CallRecorder;
  // Asks the person before anything that can't be undone (step 16,
  // src/confirm.ts). A tool calls it last, after every other check.
  confirm: Confirm;
  // Starts and wakes the purchase-order approval Workflow runs (step 21,
  // src/inventory/approval.ts). Only the order tools use it.
  approvals: ApprovalRuns;
}

// ---- Company tools (admins only) --------------------------------------------

const MEMBER_LIMIT_ERROR = "limit must be a whole number from 1 to 50.";

// Strict, like every tool's input: an argument the tool doesn't have,
// such as an org_id naming another company, is refused, not quietly dropped.
const listMembersInput = z.strictObject(
  {
    limit: z
      .number({ error: MEMBER_LIMIT_ERROR })
      .int(MEMBER_LIMIT_ERROR)
      .min(1, MEMBER_LIMIT_ERROR)
      .max(50, MEMBER_LIMIT_ERROR)
      .default(25)
      .describe("How many members to return in this page, 1 to 50. Defaults to 25."),
    cursor: z
      .string({ error: "cursor must be the nextCursor text from a previous list_company_members call." })
      .regex(/^\d{1,6}$/, "cursor must be the nextCursor text from a previous list_company_members call. Leave it out to start again.")
      .optional()
      .describe("The nextCursor value from a previous list_company_members call. Leave out for the first page."),
  },
  {
    error: (issue: { code: string; keys?: string[] }) =>
      issue.code === "unrecognized_keys"
        ? `Unknown argument(s): ${(issue.keys ?? []).join(", ")}. list_company_members takes only limit and cursor, and always lists the company you connected to.`
        : undefined,
  },
);
type ListMembersInput = z.infer<typeof listMembersInput>;

const listMembersOutput = z.object({
  members: z
    .array(
      z.object({
        userId: z.string().describe("The member's user ID."),
        name: z.string().describe("The member's name."),
        email: z.string().describe("The member's email address."),
        role: z.enum(["owner", "admin", "member"]).describe("Their role in the company: owner, admin or member."),
        joinedAt: z.string().describe("When they joined the company."),
      }),
    )
    .describe("The members in this page, oldest membership first."),
  total: z.number().int().describe("How many members the company has in all."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor to get the next page, or null if this is the last page."),
});

// Tools that act on the caller's whole company.
export function registerCompanyTools(server: McpServer, { tenant, call, confirm, listMembers, directory, userState, database }: ToolDeps): void {
  server.registerTool(
    "list_company_members",
    {
      scopeChallenge: scopeFor("list_company_members"),
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company (the one they chose when they connected), with each person's name, email and role, a page at a time. Only owners and admins of the company may use it: for anyone else it returns an error saying so, and calling it again won't help.",
      inputSchema: listMembersInput,
      outputSchema: listMembersOutput,
      annotations: READ_ONLY,
    },
    recoverable(call, "list_company_members", TRY_AGAIN, async ({ limit, cursor }: ListMembersInput) => {
      // The role check happens here, on every call, from the role read from
      // D1 for this request. Hiding the tool from members wouldn't be enough:
      // anyone who knows its name could still call it.
      if (!isAdmin(tenant)) {
        return toolError(
          "Forbidden (403): only an owner or admin of this company can list its members, and you are a member. Tell the user to ask one of their company's admins.",
        );
      }

      const offset = cursor === undefined ? 0 : Number(cursor);
      // The company comes from the tenant context, never from the input.
      const { members, total } = await listMembers(tenant.orgId, { limit, offset });
      const nextOffset = offset + members.length;
      const nextCursor = members.length > 0 && nextOffset < total ? String(nextOffset) : null;

      const lines = members.map((m) => `- ${oneLine(m.name)} <${m.email}> (${m.role})`);
      let text =
        members.length > 0
          ? `${members.length} of ${total} member(s):\n${lines.join("\n")}`
          : offset === 0
            ? "This company has no members."
            : "No more members. This was the last page.";
      if (nextCursor) text += `\nMore members exist: call list_company_members with cursor "${nextCursor}".`;

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { members, total, nextCursor },
      };
    }),
  );

  // ---- list_my_companies ------------------------------------------------------

  server.registerTool(
    "list_my_companies",
    {
      scopeChallenge: scopeFor("list_my_companies"),
      title: "List my companies",
      description:
        "Lists every company the signed-in user belongs to, with their role in each, and marks the one this connection works in. It does not switch companies: no tool can. To work in another company, the user reconnects the Stockroom connector and chooses that company when asked. Use it when the user asks which companies they have, or wants to work in a different one.",
      inputSchema: strict("list_my_companies", {}, "no arguments"),
      outputSchema: z.object({
        companies: z
          .array(
            z.object({
              name: z.string().describe("The company's name."),
              role: z.enum(["owner", "admin", "member"]).describe("The user's role in it."),
              current: z.boolean().describe("True for the company this connection works in."),
            }),
          )
          .describe("The user's companies, oldest membership first."),
        current: z.string().describe("The name of the company this connection works in."),
        how_to_switch: z.string().describe("What the user must do to work in another company."),
      }),
      annotations: READ_ONLY,
    },
    recoverable(call, "list_my_companies", TRY_AGAIN, async () => {
      // The user's own memberships only, from the verified user ID.
      const mine = await directory.myCompanies(tenant.userId);
      const companies = mine.map((c) => ({ name: c.name, role: c.role, current: c.orgId === tenant.orgId }));
      const current = mine.find((c) => c.orgId === tenant.orgId)?.name ?? "your current company";
      const howToSwitch =
        "To work in another company, disconnect and reconnect the Stockroom connector in Claude or ChatGPT, then choose that company on the 'Choose a company' page. This connection stays with its company until then.";
      const lines = companies.map((c) => `- ${oneLine(c.name)} (${c.role})${c.current ? " ← this connection" : ""}`);
      return {
        content: [{ type: "text" as const, text: `You belong to ${companies.length} company(ies):\n${lines.join("\n")}\n${howToSwitch}` }],
        structuredContent: { companies, current, how_to_switch: howToSwitch },
      };
    }),
  );

  // ---- invite_member (admins only) ---------------------------------------------

  const EMAIL_ERROR = "email must be one email address, such as name@example.com.";
  const inviteInput = strict(
    "invite_member",
    {
      email: z.email({ error: EMAIL_ERROR }).max(254, EMAIL_ERROR).describe("The email address of the person to invite."),
      role: z
        .enum(["member", "admin"], { error: "role must be member or admin." })
        .default("member")
        .describe("Their role once they accept: member (the default) or admin. Only an owner may invite an admin."),
      confirmation_token: confirmationToken,
    },
    "email, role and confirmation_token",
  );
  type InviteInput = z.infer<typeof inviteInput>;

  server.registerTool(
    "invite_member",
    {
      scopeChallenge: scopeFor("invite_member"),
      title: "Invite a member",
      description:
        "Invites someone by email to the company this connection works in, and returns a link for them. This server sends no email: give the link to the user to pass on. The invitee opens it, signs in (or creates an account) with that same email address, which must be verified, and accepts. Only owners and admins may invite; only an owner may invite an admin. For anyone else it returns a Forbidden (403) error. Asking again for the same person returns the same open invitation. " +
        CONFIRM_NOTE,
      inputSchema: inviteInput,
      outputSchema: z.object({
        email: z.string().describe("The invited email address, in lower case."),
        role: z.enum(["member", "admin"]).describe("The role they get when they accept."),
        accept_url: z.string().describe("The link the invitee opens to accept."),
        expires_at: z.string().describe("When the invitation stops working (ISO 8601)."),
        reused: z.boolean().describe("True if this is an invitation that was already open."),
      }),
      annotations: ADDITIVE,
    },
    recoverable(call, "invite_member", TRY_AGAIN, rateLimited({ userState, call }, async (args: InviteInput, ctx) => {
      if (!isAdmin(tenant)) return forbidden("invite people");
      const { email, role } = args;
      const check = await directory.checkInvite(tenant, { email, role });
      // Giving someone a way in is easy to miss and hard to take back. An
      // invitation that is already open gives nothing new.
      if (check.ok && !check.alreadyOpen) {
        const stop = await confirm(ctx, {
          tool: "invite_member",
          args,
          summary: `Invite ${quoted(check.email)} to this company as ${role === "admin" ? "a manager, who can approve purchase orders, invite and remove people and change the company's settings" : "a staff member, who can see stock and build purchase orders"}. Anyone who signs in with that verified email address and has the link can join for 48 hours.`,
          word: check.email,
        });
        if (stop) return stop;
      }
      const outcome = check.ok ? await directory.invite(tenant, { email, role }) : check;
      if (!outcome.ok) {
        return toolError(
          outcome.reason === "forbidden_role"
            ? "Forbidden (403): only an owner can invite someone as an admin, and you are an admin. Invite them as a member, or ask an owner."
            : `${email.toLowerCase()} is already a member of this company. Nothing was sent.`,
        );
      }
      const text = `${outcome.reused ? "An invitation was already open" : "Invitation created"} for ${outcome.email} as ${outcome.role}, valid until ${outcome.expiresAt}. This server sends no email: give the user this link to pass on: ${outcome.acceptUrl} . The invitee must sign in with ${outcome.email}, and that email must be verified, before they can accept.`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: {
          email: outcome.email,
          role: outcome.role,
          accept_url: outcome.acceptUrl,
          expires_at: outcome.expiresAt,
          reused: outcome.reused,
        },
      };
    })),
  );

  // ---- remove_member (admins only) ---------------------------------------------

  const removeInput = strict(
    "remove_member",
    {
      email: z.email({ error: EMAIL_ERROR }).max(254, EMAIL_ERROR).describe("The email address of the member to remove."),
      confirmation_token: confirmationToken,
    },
    "email and confirmation_token",
  );
  type RemoveInput = z.infer<typeof removeInput>;

  server.registerTool(
    "remove_member",
    {
      scopeChallenge: scopeFor("remove_member"),
      title: "Remove a member",
      description:
        "Removes a person from the company this connection works in, by their email address. They lose access on their very next call, and any open invitation for them is cancelled. It can't remove an owner or the caller themselves; only an owner may remove an admin. Only owners and admins may use it: for anyone else it returns a Forbidden (403) error. This can't be undone except by inviting them again. " +
        CONFIRM_NOTE,
      inputSchema: removeInput,
      outputSchema: z.object({
        email: z.string().describe("The removed member's email, in lower case."),
        removed_role: z.enum(["owner", "admin", "member"]).describe("The role they had."),
        canceled_invitations: z.number().int().describe("How many open invitations for them were cancelled."),
      }),
      annotations: DESTRUCTIVE,
    },
    recoverable(call, "remove_member", TRY_AGAIN, rateLimited({ userState, call }, async (args: RemoveInput, ctx) => {
      if (!isAdmin(tenant)) return forbidden("remove members");
      const { email } = args;
      const check = await directory.checkRemoval(tenant, email);
      if (check.ok) {
        const invitations = check.openInvitations > 0 ? ` and cancel their ${check.openInvitations} open invitation(s)` : "";
        const stop = await confirm(ctx, {
          tool: "remove_member",
          args,
          summary: `Remove ${quoted(check.email)} (${check.role}) from this company${invitations}. They lose access at once, and work they started in the background stops. It can't be undone except by inviting them again.`,
          word: check.email,
        });
        if (stop) return stop;
      }
      const outcome = check.ok ? await directory.remove(tenant, email) : check;
      if (!outcome.ok) {
        const shown = email.toLowerCase();
        const reasons = {
          not_found: `No member of this company has the email ${shown}. Nothing was changed. Check the address with list_company_members.`,
          self: "You can't remove yourself with this tool. Ask another owner or admin of the company to do it.",
          owner: `${shown} is an owner of this company, and owners can't be removed with this tool. Nothing was changed.`,
          forbidden_admin: `Forbidden (403): ${shown} is an admin, and only an owner can remove an admin. Ask one of the company's owners.`,
        } as const;
        return toolError(reasons[outcome.reason]);
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Removed ${outcome.email} (${outcome.removedRole}) from this company. They lose access on their next call.${outcome.canceledInvitations > 0 ? ` ${outcome.canceledInvitations} open invitation(s) for them were cancelled.` : ""}`,
          },
        ],
        structuredContent: { email: outcome.email, removed_role: outcome.removedRole, canceled_invitations: outcome.canceledInvitations },
      };
    })),
  );

  // ---- list_audit_log (admins only) ----------------------------------------------

  const AUDIT_LIMIT_ERROR = "limit must be a whole number from 1 to 50.";
  const AUDIT_CURSOR_ERROR = "cursor must be the nextCursor text from a previous list_audit_log call. Leave it out to start from the newest entry.";
  const auditInput = strict(
    "list_audit_log",
    {
      action: z
        .string()
        .regex(/^[a-z][a-z0-9_:-]{0,79}$/, "action must be a tool's name, such as remove_member, or job:import, job:report.")
        .optional()
        .describe("Only this tool's calls (such as remove_member), or a background job's (job:import or job:report). Leave out for everything."),
      limit: z.number({ error: AUDIT_LIMIT_ERROR }).int(AUDIT_LIMIT_ERROR).min(1, AUDIT_LIMIT_ERROR).max(50, AUDIT_LIMIT_ERROR).default(20).describe("How many entries to return, 1 to 50. Defaults to 20."),
      cursor: z.string().regex(/^[A-Za-z0-9+/=]{1,200}$/, AUDIT_CURSOR_ERROR).optional().describe("The nextCursor value from a previous list_audit_log call, for older entries."),
    },
    "action, limit and cursor",
  );
  type AuditInput = z.infer<typeof auditInput>;

  server.registerTool(
    "list_audit_log",
    {
      scopeChallenge: scopeFor("list_audit_log"),
      title: "List the audit log",
      description:
        "Lists who used which Stockroom tool in this company, when, and how it went, newest first. Use it when an owner or admin asks who did something, or whether anything unusual happened. Each entry has the person's user ID (match it with list_company_members), the tool, the outcome (ok, asked: it only asked for confirmation, refused, rejected: the call was not allowed or not valid, failed) and how a change was confirmed. It never holds what was asked or answered. Entries can't be changed or deleted. Only owners and admins may read it: for a member it returns a Forbidden (403) error.",
      inputSchema: auditInput,
      outputSchema: z.object({
        entries: z.array(
          z.object({
            at: z.string().describe("When (ISO 8601, UTC)."),
            actor: z.string().describe("The user's ID, or service:<name> for a job with no person behind it."),
            action: z.string().describe("The tool, or job:<name> for background work."),
            outcome: z.string(),
            detail: z.string().nullable().describe("A short code, such as confirmed_by_form, confirmation_declined, missing_scope or not_a_member."),
            request_id: z.string().describe("Matches the server's log lines, and the background work this request started."),
          }),
        ),
        nextCursor: z.string().nullable().describe("Pass it as cursor for older entries, or null if there are none."),
      }),
      annotations: READ_ONLY,
    },
    recoverable(call, "list_audit_log", TRY_AGAIN, async ({ action, limit, cursor }: AuditInput) => {
      if (!isAdmin(tenant)) return forbidden("read its audit log");
      const before = cursor === undefined ? null : readAuditCursor(cursor);
      if (cursor !== undefined && before === null) return toolError(AUDIT_CURSOR_ERROR);
      const rows = await database.forTenant(tenant, (query) => readAudit(query, tenant.orgId, { action: action ?? null, before, limit: limit + 1 }));
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const nextCursor = rows.length > limit && last ? btoa(JSON.stringify([last.exact_at, last.entry_id])) : null;
      const entries = page.map(({ at, actor, action: what, outcome, detail, request_id }) => ({ at, actor, action: what, outcome, detail, request_id }));
      const lines = entries.map((e) => `- ${e.at} ${e.actor} ${e.action}: ${e.outcome}${e.detail ? ` (${e.detail})` : ""}`);
      const text = entries.length === 0 ? "No audit entries match." : `${entries.length} entries, newest first:\n${lines.join("\n")}${nextCursor ? `\nOlder entries exist: call list_audit_log with cursor "${nextCursor}".` : ""}`;
      return { content: [{ type: "text" as const, text }], structuredContent: { entries, nextCursor } };
    }),
  );
}

// A cursor is only a place in the list: changing it can't show anything from
// another company, because row-level security and org_id = $1 still apply.
const auditPosition = z.tuple([z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/), z.uuid()]);
function readAuditCursor(text: string): AuditPosition | null {
  try {
    const [at, entryId] = auditPosition.parse(JSON.parse(atob(text)));
    return { at, entryId };
  } catch {
    return null;
  }
}

// A real ISO 4217 code, where the runtime can tell. Workers (V8) can.
function isKnownCurrency(code: string): boolean {
  const supported = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  return supported ? supported("currency").includes(code) : true;
}
