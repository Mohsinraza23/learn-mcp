import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it, vi } from "vitest";
import { neonDatabase } from "../src/db";
import type { CompanyMember, ListMembers } from "../src/members";
import { createServer } from "../src/server";
import type { TenantContext } from "../src/tenant";
import { unusedCompanyDeps } from "./fakes";

// The server answers both protocol versions: 2026-07-28 clients, and older
// (2025-11-25) clients through the handler's stateless legacy path.
const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};
type Message<R = ToolResult> = { id: number; result?: R; error?: { code: number; message: string } };
type ListedTool = { name: string; title?: string; outputSchema?: unknown; annotations?: Record<string, boolean> };

let nextRequestId = 1;

// The caller unless a test needs another. These tests are about the tools, so
// they build the MCP server directly with a fixed tenant context instead of signing
// in. The token check in front of /mcp has its own tests in auth.test.ts.
const TEST_TENANT: TenantContext = { userId: "user-test", orgId: "org-test", role: "member", tier: "shared", databaseBinding: null, requestId: "req-test" };

type Target = (request: Request) => Promise<Response>;

// Builds a server for one tenant context and member list, with this run's Neon
// database behind it.
function serverWith(
  tenant: TenantContext = TEST_TENANT,
  listMembers: ListMembers = () => Promise.resolve({ members: [], total: 0 }),
): Target {
  const handler = createMcpHandler(
    () => createServer({ tenant, listMembers, database: neonDatabase(env.HYPERDRIVE.connectionString), ...unusedCompanyDeps }),
    { route: "/mcp" },
  );
  return (request) => handler(request, env, createExecutionContext());
}

// Sends one JSON-RPC request the way a client of that protocol version would
// over Streamable HTTP, and reads the reply.
async function send<R = ToolResult>(
  protocolVersion: string,
  method: string,
  baseParams: Record<string, unknown>,
  target: Target,
  expectedStatus = 200,
): Promise<Message<R>> {
  const id = nextRequestId++;
  const mcpName = typeof baseParams.name === "string" ? baseParams.name : undefined;
  const params =
    protocolVersion === MODERN
      ? {
          ...baseParams,
          // 2026-07-28 has no handshake: every request carries this metadata.
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        }
      : baseParams;

  const response = await target(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": protocolVersion,
        ...(protocolVersion === MODERN ? { "Mcp-Method": method, ...(mcpName ? { "Mcp-Name": mcpName } : {}) } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
  );
  expect(response.status).toBe(expectedStatus);

  // Modern responses are plain JSON. Legacy responses are a server-sent event
  // stream whose `data:` line holds the same JSON-RPC message.
  const text = await response.text();
  if (!response.headers.get("Content-Type")?.includes("text/event-stream")) return JSON.parse(text) as Message<R>;
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data?.slice("data: ".length) ?? "{}") as Message<R>;
}

function ok<T>(message: Message): T {
  expect(message.error).toBeUndefined();
  expect(message.result?.isError).toBeFalsy();
  return message.result?.structuredContent as T;
}

describe.each([MODERN, LEGACY])("protocol %s", (protocolVersion) => {
  it("lists the five read-only database tools, create_order and the company tools, with no notes tools left", async () => {
    const listed = await send<{ tools: ListedTool[] }>(protocolVersion, "tools/list", {}, serverWith());
    const tools = listed.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "get_company_settings",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "remove_member",
      "search_sales_policy",
      "update_company_settings",
    ]);
    // What each tool may change. remove_member is the one that takes
    // something away, so it is the only destructive one; nothing reaches
    // outside this server's own stores.
    const WRITES = ["create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document"];
    // remove_member takes someone's access away; add_policy_document replaces
    // a document's old rules. Those two are destructive.
    const DESTRUCTIVE = ["remove_member", "add_policy_document"];
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.annotations, tool.name).toMatchObject({
        readOnlyHint: !WRITES.includes(tool.name),
        destructiveHint: DESTRUCTIVE.includes(tool.name),
        openWorldHint: false,
      });
    }
    for (const name of WRITES) {
      expect(tools.find((t) => t.name === name)?.annotations, name).toMatchObject({ idempotentHint: true });
    }
    // A repeated create_order with the same order_ref has no further effect.
    expect(tools.find((t) => t.name === "create_order")?.annotations).toMatchObject({ idempotentHint: true });
    // The sales tools give the same answer when called again with the same input.
    for (const name of ["describe_schema", "answer_business_question", "compare_designs", "list_orders", "get_sales_summary", "search_sales_policy", "find_products"]) {
      expect(tools.find((t) => t.name === name)?.annotations, name).toMatchObject({ idempotentHint: true });
    }
  });

  it("offers no resources or prompts", async () => {
    // With none registered, the server has no resources/list or prompts/list
    // at all, so it answers -32601 (method not found): no note:// resource and
    // no notes prompt are left. On 2026-07-28 that error also comes with HTTP
    // 404; the legacy path sends every JSON-RPC reply with HTTP 200.
    const status = protocolVersion === MODERN ? 404 : 200;
    for (const method of ["resources/list", "prompts/list"]) {
      const message = await send(protocolVersion, method, {}, serverWith(), status);
      expect(message.result, method).toBeUndefined();
      expect(message.error?.code, method).toBe(-32601);
    }
  });
});

describe("list_company_members", () => {
  const MEMBERS: CompanyMember[] = [
    { userId: "u1", name: "Owner One", email: "owner@example.test", role: "owner", joinedAt: "2026-12-01T00:00:00.000Z" },
    { userId: "u2", name: "Admin Two", email: "admin@example.test", role: "admin", joinedAt: "2026-12-02T00:00:00.000Z" },
    { userId: "u3", name: "Member Three", email: "member@example.test", role: "member", joinedAt: "2026-12-03T00:00:00.000Z" },
  ];
  // A member list that records which company it was asked about.
  const directory = () =>
    vi.fn<ListMembers>((_orgId, { limit, offset }) =>
      Promise.resolve({ members: MEMBERS.slice(offset, offset + limit), total: MEMBERS.length }),
    );
  const as = (tenant: TenantContext, listMembers: ListMembers) => (args: Record<string, unknown>) =>
    send(MODERN, "tools/call", { name: "list_company_members", arguments: args }, serverWith(tenant, listMembers));

  it("refuses a member with a clear 403-style error and reads nothing", async () => {
    const listMembers = directory();
    const result = await as(TEST_TENANT, listMembers)({});
    expect(result.result?.isError).toBe(true);
    expect(result.result?.content[0]?.text).toContain("Forbidden (403)");
    expect(result.result?.content[0]?.text).toContain("only an owner or admin");
    expect(listMembers).not.toHaveBeenCalled();
  });

  it("lists the caller's own company for an admin or owner, a page at a time", async () => {
    for (const role of ["admin", "owner"] as const) {
      const listMembers = directory();
      const tenant: TenantContext = { userId: "u2", orgId: "org-admin", role, tier: "shared", databaseBinding: null, requestId: "req-admin" };
      const call = as(tenant, listMembers);

      const first = ok<{ members: CompanyMember[]; total: number; nextCursor: string | null }>(await call({ limit: 2 }));
      expect(first.members.map((m) => m.email)).toEqual(["owner@example.test", "admin@example.test"]);
      expect(first.total).toBe(3);
      expect(first.nextCursor).toBe("2");

      const second = ok<{ members: CompanyMember[]; nextCursor: string | null }>(await call({ limit: 2, cursor: first.nextCursor }));
      expect(second.members.map((m) => m.role)).toEqual(["member"]);
      expect(second.nextCursor).toBeNull();

      // Always the company from the tenant context: the tool has no company input.
      expect(listMembers.mock.calls.every(([orgId]) => orgId === "org-admin")).toBe(true);
    }
  });

  it("rejects input outside the schema with a message that says how to fix it", async () => {
    const admin: TenantContext = { userId: "u2", orgId: "org-admin", role: "admin", tier: "shared", databaseBinding: null, requestId: "req-admin" };
    const result = await as(admin, directory())({ limit: 500 });
    const text = result.error?.message ?? result.result?.content[0]?.text ?? "";
    expect(text).toContain("limit must be a whole number from 1 to 50.");
  });
});
