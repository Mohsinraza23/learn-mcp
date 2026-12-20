import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { neonDatabase } from "../src/db";
import type { CompanyMember } from "../src/members";
import { createServer } from "../src/server";
import {
  isAdmin,
  resolveTenant,
  tenantEnvelope,
  tenantEnvelopeSchema,
  tenantFromAuthInfo,
  tenantKey,
  tenantObjectName,
  type TenantContext,
  toAuthInfo,
} from "../src/tenant";
import { unusedCompanyDeps } from "./fakes";
import { connectNewUser, mcpRequest } from "./helpers";

// The tenant context (src/tenant.ts): one per request, from the verified
// token and the membership table, never from tool input. TENANCY.md, section 5.

const CTX: TenantContext = { orgId: "org-a", userId: "user-1", role: "member", tier: "shared", databaseBinding: null, requestId: "req-1" };

afterEach(() => {
  vi.restoreAllMocks();
});

// ---- Unit tests: the helpers ---------------------------------------------------

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(CTX, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(CTX, "cache", "summary", "month")).toBe("org:org-a:cache:summary:month");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey({ orgId: "org-a" }, "settings")).not.toBe(tenantKey({ orgId: "org-b" }, "settings"));
  });

  it("encodes each part, so a ':' in one part can't pose as two parts or another company", () => {
    expect(tenantKey(CTX, "a:b")).not.toBe(tenantKey(CTX, "a", "b"));
    // A part that looks like another company's key stays inside this company.
    expect(tenantKey(CTX, "x:org:org-b:settings")).toMatch(/^org:org-a:/);
    expect(tenantKey(CTX, "x:org:org-b:settings").split(":")).toHaveLength(3);
  });

  it("refuses a key with no company or no parts", () => {
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow("company");
    expect(() => tenantKey(CTX)).toThrow("at least one");
    expect(() => tenantKey(CTX, "settings", "")).toThrow("at least one");
  });
});

describe("tenantObjectName", () => {
  it("names per-user state for the company and the user", () => {
    expect(tenantObjectName(CTX)).toBe("org:org-a:user:user-1");
    expect(tenantObjectName({ orgId: "org-b", userId: "user-1" })).not.toBe(tenantObjectName(CTX));
    expect(tenantObjectName({ orgId: "org-a", userId: "user-2" })).not.toBe(tenantObjectName(CTX));
  });

  it("names company-wide state for the company alone", () => {
    expect(tenantObjectName(CTX, "company")).toBe("org:org-a");
  });

  it("refuses a missing company or user", () => {
    expect(() => tenantObjectName({ orgId: "", userId: "user-1" })).toThrow();
    expect(() => tenantObjectName({ orgId: "org-a", userId: "" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, user and request, and nothing else", () => {
    const envelope = tenantEnvelope(CTX);
    expect(envelope).toEqual({ orgId: "org-a", userId: "user-1", requestId: "req-1" });
    expect(tenantEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it("is refused when a field is missing, empty or extra", () => {
    expect(tenantEnvelopeSchema.safeParse({ orgId: "org-a", userId: "user-1" }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ orgId: "", userId: "user-1", requestId: "r" }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ ...tenantEnvelope(CTX), role: "admin" }).success).toBe(false);
  });
});

describe("roles and the context itself", () => {
  it("treats owners and admins as admins, and members as not", () => {
    expect(isAdmin({ role: "owner" })).toBe(true);
    expect(isAdmin({ role: "admin" })).toBe(true);
    expect(isAdmin({ role: "member" })).toBe(false);
  });

  it("refuses to run handlers without a verified context", () => {
    expect(() => tenantFromAuthInfo(undefined)).toThrow("No verified tenant");
    const info = toAuthInfo({}, CTX, "http://localhost:8787/mcp", unusedCompanyDeps.call);
    expect(tenantFromAuthInfo(info)).toEqual(CTX);
    expect(() => tenantFromAuthInfo({ ...info, extra: { tenant: { ...CTX, tier: "other" } } })).toThrow();
  });

  it("is resolved once, frozen, with a fresh request ID each time", async () => {
    const { userId, orgId } = await connectNewUser();
    const claims = { sub: userId, org_id: orgId };
    const first = await resolveTenant(claims, env.AUTH_DB);
    const second = await resolveTenant(claims, env.AUTH_DB);
    if (!first.ok || !second.ok) throw new Error("expected both to resolve");
    expect(Object.isFrozen(first.tenant)).toBe(true);
    expect(first.tenant.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.tenant.requestId).not.toBe(second.tenant.requestId);
    // No tenants row: the shared tier.
    expect(first.tenant).toMatchObject({ tier: "shared", databaseBinding: null });
    // The tier is read from D1's tenants table in the same query as the role,
    // on every request, so a move takes effect on the next call.
    await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?1, 'dedicated', 'TENANT_DB_ENTERPRISE')`)
      .bind(orgId)
      .run();
    const dedicated = await resolveTenant(claims, env.AUTH_DB);
    expect(dedicated).toMatchObject({ ok: true, tenant: { tier: "dedicated", databaseBinding: "TENANT_DB_ENTERPRISE" } });
    await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "org_id" = ?1').bind(orgId).run();
    expect(await resolveTenant(claims, env.AUTH_DB)).toMatchObject({ ok: true, tenant: { tier: "shared", databaseBinding: null } });
  });

  it("never tells a non-member a company's tier", async () => {
    const owner = await connectNewUser();
    const stranger = await connectNewUser();
    await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?1, 'dedicated', 'TENANT_DB_ENTERPRISE')`)
      .bind(owner.orgId)
      .run();
    const result = await resolveTenant({ sub: stranger.userId, org_id: owner.orgId }, env.AUTH_DB);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/dedicated|TENANT_DB/);
    await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "org_id" = ?1').bind(owner.orgId).run();
  });
});

// ---- Negative tests, through the whole Worker with real tokens --------------------

type ToolResult = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };

async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

const setRole = (userId: string, orgId: string, role: string) =>
  env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind(role, userId, orgId).run();

describe("a removed member's token", () => {
  it("is refused on the very next request, for every method", async () => {
    const { accessToken, userId, orgId } = await connectNewUser();
    expect((await mcpRequest(accessToken, "tools/list")).status).toBe(200);
    expect((await callTool(accessToken, "list_company_members", {})).isError).toBeFalsy();

    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(userId, orgId).run();

    // The token itself is still valid (not expired, right signature): only
    // the membership check stops it.
    for (const [method, params] of [
      ["tools/list", {}],
      ["tools/call", { name: "list_company_members", arguments: {} }],
      ["tools/call", { name: "list_orders", arguments: {} }],
    ] as const) {
      const response = await mcpRequest(accessToken, method, params);
      expect(response.status, method).toBe(403);
      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message, method).toContain("no longer a member");
    }
  });
});

describe("a demoted admin", () => {
  it("can't call an admin tool on the next request, with the same token", async () => {
    const user = await connectNewUser();
    await setRole(user.userId, user.orgId, "admin");

    const listed = await callTool(user.accessToken, "list_company_members", {});
    expect(listed.isError).toBeFalsy();
    expect(listed.structuredContent).toMatchObject({ total: 1, members: [{ userId: user.userId, role: "admin" }] });

    await setRole(user.userId, user.orgId, "member");
    const refused = await callTool(user.accessToken, "list_company_members", {});
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("Forbidden (403)");
    expect(JSON.stringify(refused)).not.toContain(user.email);

    // Still a member, so still allowed to read the company's own sales data:
    // membership decides which company, the role decides what.
    expect((await callTool(user.accessToken, "list_orders", {})).isError).toBeFalsy();
  });
});

describe("a tool argument that names another company or user", () => {
  it("is refused by every tool, and never reaches the other company", async () => {
    const [a, b] = [await connectNewUser(), await connectNewUser()];
    const attempts: [string, Record<string, unknown>][] = [
      ["list_company_members", { org_id: b.orgId }],
      ["list_company_members", { orgId: b.orgId }],
      ["list_company_members", { user_id: b.userId }],
      ["list_orders", { org_id: b.orgId }],
      ["list_orders", { user_id: b.userId }],
      ["get_sales_summary", { group_by: "month", organization_id: b.orgId }],
      ["answer_business_question", { question: "monthly_revenue", tenant: b.orgId }],
      ["describe_schema", { company: b.orgId }],
      ["compare_designs", { question: "total_revenue", org_id: b.orgId }],
      ["create_order", { order_ref: "X-1", customer_email: "x@example.test", lines: [{ product: "x", quantity: 1 }], org_id: b.orgId }],
    ];
    for (const [tool, args] of attempts) {
      const result = await callTool(a.accessToken, tool, args);
      const label = `${tool} ${Object.keys(args).join(",")}`;
      expect(result.isError, label).toBe(true);
      expect(result.content[0]?.text, label).toContain("Unknown argument(s)");
      expect(JSON.stringify(result), label).not.toContain(b.email);
    }

    // Without the extra argument, A sees only A's company.
    const own = await callTool(a.accessToken, "list_company_members", {});
    expect(own.structuredContent).toMatchObject({ total: 1, members: [{ userId: a.userId }] });
    expect(JSON.stringify(own)).not.toContain(b.userId);
  });

  it("is not even offered: no tool's input has a company or user field", async () => {
    const { accessToken } = await connectNewUser();
    const response = await mcpRequest(accessToken, "tools/list");
    const { result } = (await response.json()) as { result: { tools: { name: string; inputSchema: unknown }[] } };
    expect(result.tools.length).toBeGreaterThan(0);
    for (const tool of result.tools) {
      // Every property name, at any depth (create_order's lines included).
      const names = JSON.stringify(tool.inputSchema).match(/"([A-Za-z_]+)":\{/g) ?? [];
      for (const name of names) expect(name, tool.name).not.toMatch(/org|user|company|tenant/i);
      expect((tool.inputSchema as { additionalProperties?: unknown }).additionalProperties, tool.name).toBe(false);
    }
  });
});

// ---- The log line -----------------------------------------------------------------

describe("one structured log line per tool call", () => {
  const MEMBERS: CompanyMember[] = [
    { userId: "u1", name: "Secret Name", email: "secret@example.test", role: "owner", joinedAt: "2026-12-01T00:00:00.000Z" },
  ];

  // Calls list_company_members on a server built for one tenant context.
  async function callAs(tenant: TenantContext, args: Record<string, unknown>) {
    const handler = createMcpHandler(
      () =>
        createServer({
          tenant,
          listMembers: () => Promise.resolve({ members: MEMBERS, total: 1 }),
          database: neonDatabase(env.HYPERDRIVE.connectionString),
          ...unusedCompanyDeps,
          // For this tenant, as src/index.ts builds it.
          call: { ...unusedCompanyDeps.call, requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId },
        }),
      { route: "/mcp" },
    );
    const response = await handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "list_company_members",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "list_company_members",
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
      env,
      createExecutionContext(),
    );
    return (await response.json()) as { result: ToolResult };
  }

  function captureLogs() {
    const lines: unknown[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(...args));
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(...args));
    return lines;
  }

  it("names the request, company, user, tool, outcome and duration, and no inputs or results", async () => {
    const lines = captureLogs();
    const admin: TenantContext = { ...CTX, role: "admin", requestId: "req-log-1" };
    const { result } = await callAs(admin, { limit: 7 });
    expect(result.isError).toBeFalsy();

    const calls = lines.filter((l) => (l as { event?: string }).event === "tool_call");
    expect(calls).toEqual([
      {
        event: "tool_call",
        requestId: "req-log-1",
        orgId: "org-a",
        userId: "user-1",
        tool: "list_company_members",
        outcome: "ok",
        durationMs: expect.any(Number),
      },
    ]);
    // The result (names, emails) and the input (limit) are not in any log.
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain("secret@example.test");
    expect(logged).not.toContain("Secret Name");
    expect(logged).not.toContain('"limit"');
  });

  it("records a refusal as 'refused', still with no result text", async () => {
    const lines = captureLogs();
    const { result } = await callAs({ ...CTX, requestId: "req-log-2" }, {});
    expect(result.isError).toBe(true);
    const calls = lines.filter((l) => (l as { event?: string }).event === "tool_call");
    expect(calls).toEqual([expect.objectContaining({ requestId: "req-log-2", tool: "list_company_members", outcome: "refused" })]);
    expect(JSON.stringify(lines)).not.toContain("Forbidden");
  });
});
