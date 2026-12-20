import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Database, neonDatabase, newClient } from "../src/db";
import { placementFrom, resolveTenant, TenantPlacementError } from "../src/tenant";
import { TENANT_DATABASES } from "../src/tenant-databases";
import { dedicatedDatabasesFrom, type RoutedTenant, tenantRouter, TenantRoutingError } from "../src/tenant-router";
import { connectNewUser, mcpRequest } from "./helpers";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// The tenant router (src/tenant-router.ts) and the enterprise tier: a company
// whose tenants row (in D1) says "dedicated" is served from its own database, a
// shared-tier company from the shared one, and the tools never know which.
// In tests the enterprise company's own database is the run's second
// throwaway database (vitest.config.ts, TENANT_DB_ENTERPRISE).

// ---- Unit tests: routing with fake databases ---------------------------------------

// A fake database that answers every query with its own name.
function fake(name: string): Database & { forTenant: ReturnType<typeof vi.fn> } {
  return { forTenant: vi.fn((_tenant, work) => work(() => Promise.resolve([{ from: name }]))) } as never;
}

describe("tenantRouter", () => {
  const shared = fake("shared");
  const enterprise = fake("enterprise");
  const router = tenantRouter(shared, new Map([["TENANT_DB_ENTERPRISE", enterprise]]));
  const read = (tenant: RoutedTenant) => router.forTenant(tenant, (query) => query("SELECT 1"));

  it("sends a shared-tier company to the shared database", async () => {
    expect(await read({ orgId: "org-a", tier: "shared", databaseBinding: null })).toEqual([{ from: "shared" }]);
  });

  it("sends a dedicated company to its own database, with its own company still set", async () => {
    const tenant = { orgId: "org-ent", tier: "dedicated", databaseBinding: "TENANT_DB_ENTERPRISE" } as const;
    expect(await read(tenant)).toEqual([{ from: "enterprise" }]);
    // The router passes the tenant on, so the dedicated database's
    // transaction sets this company for row-level security too.
    expect(enterprise.forTenant).toHaveBeenLastCalledWith(tenant, expect.any(Function), undefined);
  });

  it("passes the write option through", async () => {
    await router.forTenant({ orgId: "org-a", tier: "shared", databaseBinding: null }, async () => 1, { write: true });
    expect(shared.forTenant).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), { write: true });
  });

  it("never falls back to the shared database for a dedicated company it can't reach", async () => {
    shared.forTenant.mockClear();
    await expect(read({ orgId: "org-x", tier: "dedicated", databaseBinding: "TENANT_DB_MISSING" })).rejects.toThrow(TenantRoutingError);
    await expect(read({ orgId: "org-x", tier: "shared", databaseBinding: "TENANT_DB_ENTERPRISE" })).rejects.toThrow(TenantRoutingError);
    await expect(read({ orgId: "org-x", tier: "dedicated", databaseBinding: null })).rejects.toThrow(TenantRoutingError);
    expect(shared.forTenant).not.toHaveBeenCalled();
  });
});

describe("placementFrom (a tenants row, LEFT JOINed to the member row)", () => {
  it("puts a company with no row on the shared tier", () => {
    expect(placementFrom({ tier: null, database_binding: null })).toEqual({ tier: "shared", databaseBinding: null });
  });

  it("reads a dedicated row", () => {
    expect(placementFrom({ tier: "dedicated", database_binding: "TENANT_DB_ENTERPRISE" })).toEqual({
      tier: "dedicated",
      databaseBinding: "TENANT_DB_ENTERPRISE",
    });
  });

  it("refuses a row that doesn't make sense, instead of guessing the shared tier", () => {
    for (const row of [
      { tier: "dedicated", database_binding: null },
      { tier: "dedicated", database_binding: "postgresql://x" },
      { tier: "shared", database_binding: "TENANT_DB_ENTERPRISE" },
      { tier: "gold", database_binding: null },
      { tier: null, database_binding: "TENANT_DB_ENTERPRISE" },
    ]) {
      expect(() => placementFrom(row), JSON.stringify(row)).toThrow(TenantPlacementError);
    }
  });
});

describe("dedicatedDatabasesFrom", () => {
  it("builds a database for each registered binding the environment has, and ignores the rest", () => {
    const found = dedicatedDatabasesFrom({ TENANT_DB_ENTERPRISE: { connectionString: "postgresql://x/y" }, TENANT_DB_OTHER: { connectionString: "postgresql://x/z" } });
    expect([...found.keys()]).toEqual(["TENANT_DB_ENTERPRISE"]);
    expect(dedicatedDatabasesFrom({}).size).toBe(0);
  });

  it("finds the enterprise binding in the test environment", () => {
    expect([...dedicatedDatabasesFrom(env).keys()]).toEqual(TENANT_DATABASES.map((d) => d.binding));
  });
});

// ---- The enterprise tier, end to end -----------------------------------------------

type ToolResult = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
type OrderPage = { orders: { order_ref: string }[]; matching: { orders: number; revenue: string } };

async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

// Writes a company's tenants row in the test D1: what `npm run db:set-tier`
// does through the Cloudflare CLI.
async function setTier(orgId: string, binding: string | null): Promise<void> {
  if (binding === null) {
    await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "org_id" = ?1').bind(orgId).run();
    return;
  }
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?1, 'dedicated', ?2)
     ON CONFLICT ("org_id") DO UPDATE SET "tier" = excluded."tier", "database_binding" = excluded."database_binding"`,
  )
    .bind(orgId, binding)
    .run();
}

const ENTERPRISE = () => env.TEST_ENTERPRISE_OWNER_DATABASE_URL;
let shared: { token: string; orgId: string };
let enterprise: { token: string; orgId: string };
let unreachable: { token: string; orgId: string };
let sharedUser: string;
let enterpriseUser: string;

beforeAll(async () => {
  const [a, b, c] = [await connectNewUser(), await connectNewUser(), await connectNewUser()];
  shared = { token: a.accessToken, orgId: a.orgId };
  enterprise = { token: b.accessToken, orgId: b.orgId };
  sharedUser = a.userId;
  enterpriseUser = b.userId;
  unreachable = { token: c.accessToken, orgId: c.orgId };
  // A: Harbor's data, in the shared database. B: Cedar's data, in ITS OWN
  // database only, and a tenants row that says so. C: dedicated, but on a
  // binding this Worker doesn't have.
  await copyCompanyData("demo-harbor-supply", shared.orgId);
  await copyCompanyData("demo-cedar-grocers", enterprise.orgId, ENTERPRISE());
  await setTier(enterprise.orgId, "TENANT_DB_ENTERPRISE");
  await setTier(unreachable.orgId, "TENANT_DB_NOT_CONNECTED");
}, 120_000);

afterAll(async () => {
  await deleteCompanyData(shared.orgId);
  await deleteCompanyData(enterprise.orgId, ENTERPRISE());
  await setTier(enterprise.orgId, null);
  await setTier(unreachable.orgId, null);
}, 60_000);

describe("the enterprise tier, through the whole Worker", () => {
  it("reads the tier from D1's tenants table, with the membership", async () => {
    const tierOf = async (token: { orgId: string }, userId: string) => {
      const result = await resolveTenant({ sub: userId, org_id: token.orgId }, env.AUTH_DB);
      if (!result.ok) throw new Error(result.reason);
      return { tier: result.tenant.tier, databaseBinding: result.tenant.databaseBinding };
    };
    expect(await tierOf(enterprise, enterpriseUser)).toEqual({ tier: "dedicated", databaseBinding: "TENANT_DB_ENTERPRISE" });
    expect(await tierOf(shared, sharedUser)).toEqual({ tier: "shared", databaseBinding: null });
  });

  it("answers tools/list without opening any Neon database", async () => {
    // The tier came from D1 and tools/list touches no business data, so even
    // the company whose database isn't connected gets its tool list.
    expect((await mcpRequest(unreachable.token, "tools/list")).status).toBe(200);
  });

  it("serves the enterprise company from its own database, with the same tools and the same answers", async () => {
    const result = await call(enterprise.token, "list_orders", { limit: 50 });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const page = result.structuredContent as OrderPage;
    expect(page.matching).toEqual({ orders: 9, revenue: "134.45" });
    expect(page.orders.every((o) => o.order_ref.startsWith("CL-"))).toBe(true);

    const summary = await call(enterprise.token, "get_sales_summary", { group_by: "customer" });
    expect(summary.structuredContent).toMatchObject({ totals: { orders: 9, revenue: "134.45" } });
  });

  it("serves the shared-tier company from the shared database, and neither sees the other", async () => {
    const page = (await call(shared.token, "list_orders", { limit: 50 })).structuredContent as OrderPage;
    expect(page.matching).toEqual({ orders: 9, revenue: "460.25" });
    expect(JSON.stringify(page)).not.toMatch(/CL-50|Hina Raza/);
    expect(JSON.stringify(await call(enterprise.token, "list_orders", { limit: 50 }))).not.toMatch(/HS-10|Bilal Ahmed/);
  });

  it("keeps each company's rows in its own database only", async () => {
    const count = (orgId: string, url?: string) =>
      ownerRows<{ n: number }>("SELECT count(*)::int AS n FROM sales WHERE org_id = $1", [orgId], url).then((r) => r[0]?.n);
    expect(await count(enterprise.orgId)).toBe(0);
    expect(await count(enterprise.orgId, ENTERPRISE())).toBe(9);
    expect(await count(shared.orgId, ENTERPRISE())).toBe(0);
  });

  it("writes the enterprise company's new order into its own database", async () => {
    const ref = `ENT-${crypto.randomUUID().slice(0, 8)}`;
    const created = await call(enterprise.token, "create_order", {
      order_ref: ref,
      customer_email: "hina.raza@example.com",
      lines: [{ product: "Basmati rice 5kg", quantity: 1 }],
    });
    expect(created.isError, created.content[0]?.text).toBeFalsy();
    expect(await ownerRows("SELECT org_id FROM sales WHERE order_ref = $1", [ref], ENTERPRISE())).toEqual([{ org_id: enterprise.orgId }]);
    expect(await ownerRows("SELECT org_id FROM sales WHERE order_ref = $1", [ref])).toEqual([]);
  });

  it("fails a dedicated company whose database isn't connected, and never shows it the shared database", async () => {
    // C has no data anywhere, so an answer from the shared database would be
    // an empty list that looks like "no sales". It must be an error instead.
    const result = await call(unreachable.token, "list_orders");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("problem on the server");
    expect(result.structuredContent).toBeUndefined();
  });
});

describe("the dedicated database keeps row-level security", () => {
  it("has the same forced policies on every business table", async () => {
    const rows = await ownerRows<{ tables: number; forced: number }>(
      `SELECT count(*)::int AS tables, count(*) FILTER (WHERE c.relrowsecurity AND c.relforcerowsecurity)::int AS forced
       FROM pg_class AS c
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
       WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')`,
      [],
      ENTERPRISE(),
    );
    // 24: step 20's three billing tables, and the 11 from steps 5 to 7, step 8's policy_documents and
    // policy_passages, step 10's company_playbooks, step 12's imports and
    // import_rows, step 13's sales_reports, step 14's report_tasks and step 15's
    // event_outbox and company_sales_targets, and step 16's audit_log. Every one
    // of them must be forced.
    expect(rows).toEqual([{ tables: 24, forced: 24 }]);
  });

  it("shows another company nothing, even if a call reached the wrong database", async () => {
    // As if a routing bug sent the shared-tier company's call to the
    // enterprise database: the transaction still sets ITS company, so row-level
    // security shows it none of the enterprise company's rows.
    const enterpriseDb = neonDatabase(env.TENANT_DB_ENTERPRISE.connectionString);
    const seen = await enterpriseDb.forTenant({ orgId: shared.orgId }, (query) =>
      query<{ n: number }>("SELECT count(*)::int AS n FROM sales"),
    );
    expect(seen).toEqual([{ n: 0 }]);
    // And with no company set, nothing at all.
    const client = newClient(env.TENANT_DB_ENTERPRISE.connectionString, "the no-company check");
    await client.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM sales");
      expect(rows).toEqual([{ n: 0 }]);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      await client.end();
    }
  });

});

describe("D1's tenants table", () => {
  const insert = (orgId: string, tier: string, binding: string | null) =>
    env.AUTH_DB.prepare('INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?1, ?2, ?3)').bind(orgId, tier, binding).run();

  it("only ever names a TENANT_DB_* binding, never a connection string", async () => {
    const { orgId } = await connectNewUser();
    for (const binding of [
      "postgresql://stockroom_app:secret@host/neondb",
      "tenant_db_enterprise",
      "TENANT_DB_",
      "TENANT_DB_ENTERPRISE;DROP",
      "TENANT_DB_ENTERPRISE ",
      `TENANT_DB_${"X".repeat(41)}`,
      "HYPERDRIVE",
    ]) {
      await expect(insert(orgId, "dedicated", binding), binding).rejects.toThrow(/CHECK constraint failed/);
    }
    await insert(orgId, "dedicated", `TENANT_DB_${"X".repeat(40)}`);
    await setTier(orgId, null);
  });

  it("pairs the dedicated tier with a binding, and the shared tier with none", async () => {
    const { orgId } = await connectNewUser();
    await expect(insert(orgId, "dedicated", null)).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert(orgId, "shared", "TENANT_DB_ENTERPRISE")).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert(orgId, "gold", null)).rejects.toThrow(/CHECK constraint failed/);
  });

  it("refuses a row for a company that doesn't exist, and drops a company's row with the company", async () => {
    await expect(insert("no-such-company", "dedicated", "TENANT_DB_ENTERPRISE")).rejects.toThrow(/FOREIGN KEY constraint failed/);
    const { orgId } = await connectNewUser();
    await insert(orgId, "dedicated", "TENANT_DB_ENTERPRISE");
    await env.AUTH_DB.prepare('DELETE FROM "organization" WHERE "id" = ?1').bind(orgId).run();
    expect(await env.AUTH_DB.prepare('SELECT 1 FROM "tenants" WHERE "org_id" = ?1').bind(orgId).first()).toBeNull();
  });
});
