import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database } from "./db";
import { recoverable, toolError, TRY_AGAIN } from "./errors";
import type { Identity } from "./identity";
import type { ListMembers } from "./members";

// Annotations tell the host what a tool can change, so it knows when to ask the
// user first. This tool only reads, and only from this server's own stores.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

// What the tool handlers may use for one request.
export interface ToolDeps {
  // Who is calling: userId, orgId (the company chosen when they connected)
  // and their current role. Built from the verified token, never from tool
  // arguments, so a handler can trust it.
  identity: Identity;
  // Reads a page of a company's members (from D1). Only list_company_members
  // uses it, and only for the caller's own company.
  listMembers: ListMembers;
  // Neon Postgres, through Hyperdrive. The sales tools reach it only with
  // database.forTenant(identity, ...), which sets identity.orgId as the
  // company for row-level security inside each transaction.
  database: Database;
}

// ---- Company tools (admins only) --------------------------------------------

const MEMBER_LIMIT_ERROR = "limit must be a whole number from 1 to 50.";

const listMembersInput = z.object({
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
});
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
export function registerCompanyTools(server: McpServer, { identity, listMembers }: ToolDeps): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company (the one they chose when they connected), with each person's name, email and role, a page at a time. Only owners and admins of the company may use it: for anyone else it returns an error saying so, and calling it again won't help.",
      inputSchema: listMembersInput,
      outputSchema: listMembersOutput,
      annotations: READ_ONLY,
    },
    recoverable("list_company_members", TRY_AGAIN, async ({ limit, cursor }: ListMembersInput) => {
      // The role check happens here, on every call, from the role read from
      // D1 for this request. Hiding the tool from members wouldn't be enough:
      // anyone who knows its name could still call it.
      if (!identity.isAdmin) {
        return toolError(
          "Forbidden (403): only an owner or admin of this company can list its members, and you are a member. Tell the user to ask one of their company's admins.",
        );
      }

      const offset = cursor === undefined ? 0 : Number(cursor);
      // The company comes from the verified identity, never from the input.
      const { members, total } = await listMembers(identity.orgId, { limit, offset });
      const nextOffset = offset + members.length;
      const nextCursor = members.length > 0 && nextOffset < total ? String(nextOffset) : null;

      const lines = members.map((m) => `- ${m.name} <${m.email}> (${m.role})`);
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
}
