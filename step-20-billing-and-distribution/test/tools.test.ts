import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it, vi } from "vitest";
import { neonDatabase } from "../src/db";
import type { CompanyMember, ListMembers } from "../src/members";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createServer } from "../src/server";
import { WIDGETS } from "../src/widgets/resources";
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
type ListedTool = {
  name: string;
  title?: string;
  outputSchema?: unknown;
  annotations?: Record<string, boolean>;
  _meta?: { ui?: { resourceUri?: string } };
};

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
  // Mcp-Name repeats the tool or prompt name, or for resources/read the URI.
  const mcpName =
    typeof baseParams.name === "string" ? baseParams.name : typeof baseParams.uri === "string" ? baseParams.uri : undefined;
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

// Every regular expression in a JSON Schema, with where it was found.
function patternsIn(schema: unknown, path: string): { path: string; pattern: string }[] {
  if (typeof schema !== "object" || schema === null) return [];
  return Object.entries(schema).flatMap(([key, value]) =>
    key === "pattern" && typeof value === "string" ? [{ path, pattern: value }] : patternsIn(value, `${path}/${key}`),
  );
}

// What JavaScript accepts in a pattern and Python's re module refuses:
// escapes Python doesn't know (\p{...}, \P{...}, \c, \k), \u{...}, and named
// groups written (?<name>...).
function notPortable(pattern: string): string | undefined {
  for (const [escape, letter] of pattern.matchAll(/\\(.)/gsu)) {
    if (/[a-z]/i.test(letter ?? "") && !"dDwWsSbBnrtfvxu".includes(letter ?? "")) return escape;
  }
  return /\\u\{|\(\?<(?![=!])/.exec(pattern)?.[0];
}

function ok<T>(message: Message): T {
  expect(message.error).toBeUndefined();
  expect(message.result?.isError).toBeFalsy();
  return message.result?.structuredContent as T;
}

describe.each([MODERN, LEGACY])("protocol %s", (protocolVersion) => {
  it("lists the read-only database tools, open_order_form, create_order and the company tools, with no notes tools left", async () => {
    const listed = await send<{ tools: ListedTool[] }>(protocolVersion, "tools/list", {}, serverWith());
    const tools = listed.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_report_status",
      "get_sales_kpis",
      "get_sales_summary",
      "get_sales_target",
      "invite_member",
      "list_audit_log",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "set_sales_target",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
    // What each tool may change. remove_member is the one that takes
    // something away; nothing but upgrade_plan reaches
    // outside this server's own stores.
    const WRITES = [
      "set_sales_target",
      "create_order",
      "update_company_settings",
      "update_company_playbook",
      "invite_member",
      "remove_member",
      "add_policy_document",
      "add_to_draft",
      "clear_draft",
      "submit_draft",
      "bulk_import_orders",
      "start_sales_report",
      "generate_sales_report",
      "approve_report",
      "upgrade_plan",
    ];
    // remove_member takes someone's access away; add_policy_document replaces
    // a document's old rules; clear_draft throws the user's draft away.
    // Those three are destructive.
    const DESTRUCTIVE = ["remove_member", "add_policy_document", "clear_draft"];
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      // generate_sales_report may answer with a task handle instead of a result,
      // and the SDK would check that against an output schema, so it has none.
      if (tool.name === "generate_sales_report") expect(tool.outputSchema).toBeUndefined();
      else expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.annotations, tool.name).toMatchObject({
        readOnlyHint: !WRITES.includes(tool.name),
        destructiveHint: DESTRUCTIVE.includes(tool.name),
        // upgrade_plan alone reaches out: it makes a payment page at Stripe.
        openWorldHint: tool.name === "upgrade_plan",
      });
    }
    // bulk_import_orders starts a new import on every call, and
    // start_sales_report and generate_sales_report a new report once the year's
    // last one has finished, so they are the three writes that aren't idempotent.
    const STARTS_NEW_WORK = ["bulk_import_orders", "start_sales_report", "generate_sales_report"];
    for (const name of STARTS_NEW_WORK) {
      expect(tools.find((t) => t.name === name)?.annotations, name).toMatchObject({ idempotentHint: false });
    }
    for (const name of WRITES.filter((n) => !STARTS_NEW_WORK.includes(n))) {
      expect(tools.find((t) => t.name === name)?.annotations, name).toMatchObject({ idempotentHint: true });
    }
    // A repeated create_order with the same order_ref has no further effect.
    expect(tools.find((t) => t.name === "create_order")?.annotations).toMatchObject({ idempotentHint: true });
    // The sales tools give the same answer when called again with the same input.
    for (const name of ["describe_schema", "answer_business_question", "compare_designs", "list_orders", "get_sales_summary", "get_sales_kpis", "open_order_form", "search_sales_policy", "find_products", "get_import_status", "get_report_status", "approve_report"]) {
      expect(tools.find((t) => t.name === name)?.annotations, name).toMatchObject({ idempotentHint: true });
    }
  });

  // ChatGPT gave up right after reading tools/list while seven tools had \p{Cc}
  // in a pattern (NOTES.md). A schema is read by every client, not only by
  // JavaScript, so its patterns may use only what Python understands too.
  it("uses only patterns that clients written in Python can read too", async () => {
    const listed = await send<{ tools: (ListedTool & { inputSchema: unknown })[] }>(protocolVersion, "tools/list", {}, serverWith());
    const patterns = (listed.result?.tools ?? []).flatMap((t) => [...patternsIn(t.inputSchema, `${t.name} input`), ...patternsIn(t.outputSchema, `${t.name} output`)]);
    // Not an empty pass: the tools do publish patterns.
    expect(patterns.length).toBeGreaterThan(20);
    expect(patterns.flatMap(({ path, pattern }) => (notPortable(pattern) ? [`${path}: ${notPortable(pattern)} in ${pattern}`] : []))).toEqual([]);

    // The check itself still catches what broke ChatGPT.
    for (const bad of [/^\P{Cc}+$/u, /^[^\p{Cc}]*$/u, /\u{1F600}/u, /(?<year>\d{4})/]) expect(notPortable(bad.source), bad.source).toBeDefined();
  });

  it("links exactly seven tools to their widgets, by ui:// URI", async () => {
    const listed = await send<{ tools: ListedTool[] }>(protocolVersion, "tools/list", {}, serverWith());
    const linked = Object.fromEntries(
      (listed.result?.tools ?? []).filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta?.ui?.resourceUri]),
    );
    expect(linked).toEqual({
      list_orders: WIDGETS.ordersTable.uri,
      get_sales_summary: WIDGETS.salesChart.uri,
      get_sales_kpis: WIDGETS.kpiCards.uri,
      answer_business_question: WIDGETS.answer.uri,
      open_order_form: WIDGETS.orderForm.uri,
      get_report_status: WIDGETS.taskStatus.uri,
      get_my_plan: WIDGETS.plan.uri,
    });
  });

  it("offers only the seven fixed widget resources, the same for every company, and no prompts", async () => {
    // The widgets are the only resources. They are fixed HTML: reading one as
    // two different companies gives the same bytes, with neither company's ID
    // in it, because all the data arrives later in the tool results.
    const other: TenantContext = { ...TEST_TENANT, orgId: "org-other", userId: "user-other" };
    const listed = await send<{ resources: { uri: string; mimeType?: string }[] }>(protocolVersion, "resources/list", {}, serverWith());
    expect(listed.result?.resources.map((r) => r.uri).sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
    for (const resource of listed.result?.resources ?? []) {
      expect(resource.mimeType, resource.uri).toBe(RESOURCE_MIME_TYPE);
      const read = async (tenant: TenantContext) => {
        const message = await send<{ contents: { uri: string; mimeType: string; text: string }[] }>(
          protocolVersion,
          "resources/read",
          { uri: resource.uri },
          serverWith(tenant),
        );
        const [content] = message.result?.contents ?? [];
        return content;
      };
      const mine = await read(TEST_TENANT);
      const theirs = await read(other);
      expect(mine?.mimeType, resource.uri).toBe(RESOURCE_MIME_TYPE);
      expect(mine?.text, resource.uri).toMatch(/^<!doctype html>/i);
      expect(mine?.text, resource.uri).toBe(theirs?.text);
      for (const id of [TEST_TENANT.orgId, TEST_TENANT.userId, other.orgId, other.userId]) expect(mine?.text, resource.uri).not.toContain(id);
      // Self-contained: nothing for the iframe's CSP to block.
      expect(mine?.text, resource.uri).not.toMatch(/<script[^>]+\bsrc=/i);
    }

    // Still no prompts: -32601 (method not found). On 2026-07-28 that error
    // comes with HTTP 404; the legacy path sends every JSON-RPC reply with 200.
    const status = protocolVersion === MODERN ? 404 : 200;
    const prompts = await send(protocolVersion, "prompts/list", {}, serverWith(), status);
    expect(prompts.result).toBeUndefined();
    expect(prompts.error?.code).toBe(-32601);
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
