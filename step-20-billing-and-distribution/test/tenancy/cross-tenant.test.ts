import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { neonDatabase } from "../../src/db";
import { encodeCursor } from "../../src/sales/orders";
import { COMPARISONS, QUESTIONS, SUMMARY_GROUPS } from "../../src/sales/schema";
import { settingsKey } from "../../src/settings";
import { tenantKey } from "../../src/tenant";
import { WIDGETS } from "../../src/widgets/resources";
import { mcpRequest } from "../helpers";
import { ownerRows } from "../owner";
import { call, type Company, DIRECTIONS, expectNothingOf, routedTenant, setUpCompanies, tearDownCompanies, workerDatabase } from "./companies";

// The cross-tenant suite (book lesson 19.12; TENANCY.md, "Proof"). Acting as
// one company, it tries every way across the line to the other: through every
// tool, guessed order IDs and cursors, resource and prompt URIs, KV keys, and
// a query with its WHERE clause removed. Every attempt must fail, in both
// directions: shared-tier A against dedicated B, and B against A.
//
// Each check that something is hidden also has a positive control (the
// company sees its OWN data), so a call that sees nothing at all can't pass.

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

const LONG = 180_000;

// Every tool the server offers, with arguments that are valid apart from the
// extra one each attempt adds. tools/list must match this list exactly, so a
// tool added later can't skip the suite.
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  describe_schema: {},
  answer_business_question: { question: "monthly_revenue" },
  compare_designs: { question: Object.keys(COMPARISONS)[0] },
  get_sales_summary: { group_by: "month" },
  get_sales_kpis: { from: "2026-01-01", to: "2026-12-31" },
  list_orders: {},
  open_order_form: {},
  create_order: { order_ref: "XT-1", customer_email: "x@example.test", lines: [{ product: "x", quantity: 1 }] },
  list_audit_log: {},
  list_company_members: {},
  list_my_companies: {},
  get_company_settings: {},
  get_my_plan: {},
  upgrade_plan: { plan: "pro" },
  update_company_settings: { currency: "PKR" },
  update_company_playbook: { sales_targets: ["A target"] },
  invite_member: { email: "x@example.test" },
  remove_member: { email: "x@example.test" },
  search_sales_policy: { question: "What discount may I give?" },
  find_products: { description: "something for writing" },
  add_policy_document: { document_id: "xt", content: "# XT\n1. A rule." },
  add_to_draft: { lines: [{ product: "x", quantity: 1 }] },
  view_draft: {},
  clear_draft: {},
  submit_draft: {},
  bulk_import_orders: { csv: "order_ref,sale_date,customer_email,product,quantity\nXT-1,2026-01-01,x@example.test,x,1" },
  get_import_status: { import_id: "00000000-0000-4000-8000-000000000000" },
  start_sales_report: { year: 2026 },
  generate_sales_report: { from_month: "2026-01", to_month: "2026-12" },
  get_report_status: { report_id: "00000000-0000-4000-8000-000000000000" },
  approve_report: { report_id: "00000000-0000-4000-8000-000000000000" },
  list_recent_events: {},
  get_sales_target: {},
  set_sales_target: { monthly_target: 1000 },
};

describe.each(DIRECTIONS)("%s", (_name, selfKey, otherKey) => {
  const self = () => get(selfKey);
  const other = () => get(otherKey);

  // ---- Every tool --------------------------------------------------------------

  it("every tool refuses an argument naming the other company or its user", async () => {
    const response = await mcpRequest(self().user.accessToken, "tools/list");
    const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(result.tools.map((t) => t.name).sort()).toEqual(Object.keys(VALID_ARGS).sort());

    for (const [tool, args] of Object.entries(VALID_ARGS)) {
      for (const extra of [{ org_id: other().orgId }, { organizationId: other().orgId }, { user_id: other().user.userId }, { tenant: other().orgId }]) {
        const attempt = await call(self().user.accessToken, tool, { ...args, ...extra });
        const label = `${tool} + ${Object.keys(extra)[0]}`;
        expect(attempt.isError, label).toBe(true);
        expect(attempt.content[0]?.text, label).toContain("Unknown argument(s)");
        expectNothingOf(other(), attempt, label);
      }
    }
  }, LONG);

  it("every read tool answers with its own company's data only", async () => {
    const seen: [string, unknown][] = [];
    const read = async (tool: string, args: Record<string, unknown> = {}) => {
      const result = await call(self().user.accessToken, tool, args);
      expect(result.isError, `${tool} ${JSON.stringify(args)}: ${result.content[0]?.text}`).toBeFalsy();
      seen.push([`${tool} ${JSON.stringify(args)}`, result]);
      return result;
    };
    await read("describe_schema");
    for (const question of Object.keys(QUESTIONS)) await read("answer_business_question", { question, limit: 50 });
    for (const question of Object.keys(COMPARISONS)) await read("compare_designs", { question });
    for (const group_by of Object.keys(SUMMARY_GROUPS)) await read("get_sales_summary", { group_by, limit: 50 });
    const year = await read("get_sales_kpis", { from: "2026-01-01", to: "2026-12-31" });
    const orders = await read("list_orders", { limit: 50 });
    await read("list_audit_log", { limit: 50 });
    await read("list_company_members");
    await read("list_my_companies");
    const settings = await read("get_company_settings");

    for (const [where, result] of seen) expectNothingOf(other(), result, where);
    // Positive controls: its own orders and its own settings.
    expect(orders.structuredContent).toMatchObject({ matching: { orders: 9 } });
    // The key figures hold no names to look for, so the numbers are the proof:
    // the year's revenue and orders are its own, and nothing is added to them.
    const { matching } = orders.structuredContent as { matching: { revenue: string } };
    expect((year.structuredContent as { kpis: { value: unknown }[] }).kpis.slice(0, 2).map((k) => k.value)).toEqual([matching.revenue, 9]);
    expect(JSON.stringify(orders)).toContain(self().markers[0]);
    expect(settings.structuredContent).toMatchObject({ settings: { sales_threshold: self().settingsThreshold } });
  }, LONG);

  it("searching for the other company's customer or product finds nothing", async () => {
    for (const filter of [{ customer: other().customerEmail }, { product: other().product }]) {
      const result = await call(self().user.accessToken, "list_orders", filter);
      expect(result.structuredContent, JSON.stringify(filter)).toMatchObject({ orders: [], matching: { orders: 0 } });
    }
    // Positive control: the same search for its own customer finds orders.
    const own = await call(self().user.accessToken, "list_orders", { customer: self().customerEmail });
    expect((own.structuredContent as { orders: unknown[] }).orders.length).toBeGreaterThan(0);
  });

  it("the other company's customer, product or member reads exactly like one that doesn't exist", async () => {
    const order = (email: string, product: string) => ({
      order_ref: `XT-${crypto.randomUUID().slice(0, 8)}`,
      customer_email: email,
      lines: [{ product, quantity: 1 }],
    });
    const same = (theirs: string | undefined, nobody: string | undefined, their: string, none: string) =>
      expect(theirs?.replace(their, "<x>")).toBe(nobody?.replace(none, "<x>"));

    const theirCustomer = await call(self().user.accessToken, "create_order", order(other().customerEmail, self().product));
    const noCustomer = await call(self().user.accessToken, "create_order", order("nobody@example.test", self().product));
    expect(theirCustomer.isError).toBe(true);
    same(theirCustomer.content[0]?.text, noCustomer.content[0]?.text, other().customerEmail, "nobody@example.test");

    const theirProduct = await call(self().user.accessToken, "create_order", order(self().customerEmail, other().product));
    const noProduct = await call(self().user.accessToken, "create_order", order(self().customerEmail, "No such product"));
    expect(theirProduct.isError).toBe(true);
    same(theirProduct.content[0]?.text, noProduct.content[0]?.text, other().product, "No such product");
    expectNothingOf(other(), theirProduct.content[0]?.text?.replace(other().product, ""), "create_order's catalog");

    const theirMember = await call(self().user.accessToken, "remove_member", { email: other().user.email });
    const noMember = await call(self().user.accessToken, "remove_member", { email: "nobody@example.test" });
    expect(theirMember.isError).toBe(true);
    same(theirMember.content[0]?.text, noMember.content[0]?.text, other().user.email, "nobody@example.test");
    // And the other company's owner is still its owner.
    const role = await env.AUTH_DB.prepare('SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2')
      .bind(other().user.userId, other().orgId)
      .first<{ role: string }>();
    expect(role?.role).toBe("owner");
  });

  it("changing its own settings never touches the other company's", async () => {
    const before = await call(other().user.accessToken, "get_company_settings");
    const changed = await call(self().user.accessToken, "update_company_settings", { sales_threshold: 12.34 });
    expect(changed.isError, changed.content[0]?.text).toBeFalsy();
    expect(await call(other().user.accessToken, "get_company_settings")).toEqual(before);
    // Put it back for the other tests.
    await call(self().user.accessToken, "update_company_settings", { sales_threshold: Number(self().settingsThreshold) });
  });

  // ---- Guessed order IDs and cursors --------------------------------------------

  it("a guessed or forged list_orders cursor never reaches the other company's orders", async () => {
    const [their] = await ownerRows<{ max_id: number; last_date: string }>(
      "SELECT max(sale_id) AS max_id, to_char(max(sale_date) + 1, 'YYYY-MM-DD') AS last_date FROM sales WHERE org_id = $1",
      [other().orgId],
      other().ownerUrl,
    );
    if (!their) throw new Error("the other company has no orders");
    const position = { d: their.last_date, id: their.max_id + 1 };

    // A cursor made out to the other company (or its user), positioned just
    // past its newest order: refused, with no hint of whose it was.
    for (const owner of [
      { orgId: other().orgId, userId: other().user.userId },
      { orgId: other().orgId, userId: self().user.userId },
      { orgId: self().orgId, userId: other().user.userId },
    ]) {
      const result = await call(self().user.accessToken, "list_orders", { cursor: encodeCursor(owner, position) });
      expect(result.isError, JSON.stringify(owner)).toBe(true);
      expect(result.content[0]?.text).toContain("cursor is not one list_orders gave to you");
      expectNothingOf(other(), result, "forged cursor");
    }

    // A cursor made out to itself but aimed at the other company's order IDs
    // is a valid cursor: it pages through its OWN orders and nothing else.
    for (let id = their.max_id + 1; id > Math.max(0, their.max_id - 12); id -= 4) {
      const result = await call(self().user.accessToken, "list_orders", {
        limit: 50,
        cursor: encodeCursor({ orgId: self().orgId, userId: self().user.userId }, { d: their.last_date, id }),
      });
      expect(result.isError, result.content[0]?.text).toBeFalsy();
      expectNothingOf(other(), result, `cursor at id ${id}`);
    }
  });

  it("creating an order with the other company's order number makes its own order and leaves theirs alone", async () => {
    const [their] = await ownerRows<{ order_ref: string; sale_id: number }>(
      "SELECT order_ref, sale_id FROM sales WHERE org_id = $1 ORDER BY sale_id LIMIT 1",
      [other().orgId],
      other().ownerUrl,
    );
    if (!their) throw new Error("the other company has no orders");
    const before = await ownerRows("SELECT * FROM sale_lines WHERE org_id = $1 AND sale_id = $2 ORDER BY line_no", [other().orgId, their.sale_id], other().ownerUrl);

    const result = await call(self().user.accessToken, "create_order", {
      order_ref: their.order_ref,
      customer_email: self().customerEmail,
      lines: [{ product: self().product, quantity: 1 }],
    });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expectNothingOf(other(), result, "create_order with their order number", [their.order_ref]);
    expect(await ownerRows("SELECT * FROM sale_lines WHERE org_id = $1 AND sale_id = $2 ORDER BY line_no", [other().orgId, their.sale_id], other().ownerUrl)).toEqual(before);
    // The new order is in its own company's database, not theirs.
    expect(await ownerRows("SELECT org_id FROM sales WHERE order_ref = $1 AND org_id = $2", [their.order_ref, self().orgId], self().ownerUrl)).toHaveLength(1);
  });

  // ---- Resources, prompts and their URIs ------------------------------------------

  it("the widget resources are the same fixed HTML for both companies, and no URI reaches the other company", async () => {
    // The only resources are the fixed widgets (src/widgets/resources.ts).
    // Listed and read as either company, they are identical and name neither.
    const listed = await mcpRequest(self().user.accessToken, "resources/list");
    const { result } = (await listed.json()) as { result: { resources: { uri: string }[] } };
    expect(result.resources.map((r) => r.uri).sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
    for (const { uri } of result.resources) {
      const readAs = async (company: Company) => {
        const response = await mcpRequest(company.user.accessToken, "resources/read", { uri });
        return JSON.stringify(((await response.json()) as { result: unknown }).result);
      };
      const mine = await readAs(self());
      expect(mine, uri).toBe(await readAs(other()));
      for (const id of [self().orgId, other().orgId, self().user.userId, other().user.userId]) expect(mine, uri).not.toContain(id);
      expectNothingOf(other(), mine, uri);
    }

    // A URI that names the other company is not a resource: refused, and
    // nothing of theirs comes back.
    for (const uri of [`ui://stockroom/${other().orgId}/orders`, `ui://stockroom/orders-table.html?org=${other().orgId}`]) {
      const response = await mcpRequest(self().user.accessToken, "resources/read", { uri });
      const body = (await response.json()) as { result?: unknown; error?: { code: number } };
      expect(body.result, uri).toBeUndefined();
      expect(body.error, uri).toBeDefined();
      // The error repeats the URI the test sent (which names the other
      // company); that echo is ours, not their data.
      expectNothingOf(other(), body, uri, [uri]);
    }
  });

  it("no other resource or prompt URI reaches the other company: there are none to read", async () => {
    for (const [method, params] of [
      ["resources/read", { uri: `note://${other().orgId}/1` }],
      ["resources/read", { uri: `note://${other().user.userId}/notes` }],
      ["resources/read", { uri: `stockroom://org/${other().orgId}/settings` }],
      ["prompts/list", {}],
      ["prompts/get", { name: "sales_report", arguments: { org_id: other().orgId } }],
    ] as const) {
      const response = await mcpRequest(self().user.accessToken, method, params);
      const body = (await response.json()) as { result?: unknown; error?: { code: number } };
      expect(body.result, `${method} ${JSON.stringify(params)}`).toBeUndefined();
      // prompts: method not found (-32601). resources/read of an unknown URI:
      // an error too, whichever code the SDK gives it.
      if (method.startsWith("prompts/")) expect(body.error?.code, method).toBe(-32601);
      else expect(body.error, method).toBeDefined();
      // An error may repeat what the test sent (a URI or prompt arguments
      // naming the other company); that echo is ours, not their data.
      const sent = Object.values(params).flatMap((v) => (typeof v === "string" ? [v] : Object.values(v as Record<string, string>)));
      expectNothingOf(other(), body, method, sent);
    }
  });

  // ---- KV keys ------------------------------------------------------------------------

  it("KV keys carry the company, so its cache entries never hold the other company's values", async () => {
    // Fill both caches through the tool.
    await call(self().user.accessToken, "get_company_settings");
    await call(other().user.accessToken, "get_company_settings");

    const mine = settingsKey(self());
    expect(mine).not.toBe(settingsKey(other()));
    expect(await env.SETTINGS.get(mine, "json")).toMatchObject({ sales_threshold: self().settingsThreshold });

    // Every key under its company's prefix holds only its own values.
    const prefix = `${tenantKey(self(), "x").slice(0, -"x".length)}`;
    expect(prefix).toBe(`org:${encodeURIComponent(self().orgId)}:`);
    const listed = await env.SETTINGS.list({ prefix });
    expect(listed.keys.length).toBeGreaterThan(0);
    for (const { name } of listed.keys) {
      expect(name.startsWith(prefix)).toBe(true);
      expectNothingOf(other(), await env.SETTINGS.get(name), `KV ${name}`);
    }

    // An ID crafted to look like "<self>:settings" still makes a different key,
    // because each part is URI-encoded.
    expect(tenantKey({ orgId: `${self().orgId}:settings` }, "x")).not.toBe(tenantKey(self(), "settings", "x"));

    // Planting the other company's values under its own key never shows them
    // to this one (the cache is keyed by the verified company only).
    await env.SETTINGS.put(settingsKey(other()), JSON.stringify({ currency: "EUR", fiscal_year_start_month: 1, sales_threshold: "777.77", updated_at: new Date().toISOString() }));
    expect(JSON.stringify(await call(self().user.accessToken, "get_company_settings"))).not.toContain("777.77");
    await env.SETTINGS.delete(settingsKey(other()));
  });

  // ---- A query with its WHERE clause removed -----------------------------------

  it("a query with no WHERE clause, through the Worker's own router, sees only its own rows", async () => {
    const tables = await ownerRows<{ name: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_class AS c
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
       WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p') ORDER BY 1`,
    );
    // Step 6's ten, company_settings (0007), the two policy tables (0008) and
    // company_playbooks (0011), imports and import_rows (0012), and
    // sales_reports (0013), report_tasks (0014), and event_outbox and
    // company_sales_targets (0015).
    // audit_log (0016), and the three billing tables (0017).
    expect(tables).toHaveLength(24);
    // One transaction, as a tool's would be, with every table read in full.
    const seen = await workerDatabase().forTenant(routedTenant(self()), async (query) => {
      const result: Record<string, string[]> = {};
      for (const { name } of tables) {
        result[name] = (await query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${name}`)).map((r) => r.org_id);
      }
      return result;
    });
    for (const { name } of tables) {
      // Positive control: its own rows are there; and nobody else's.
      expect(seen[name], name).toEqual([self().orgId]);
    }
  });

  it("the same query sent to the other company's database sees nothing at all", async () => {
    // As if the router had a bug and sent this company's call to the other
    // company's database: the transaction still acts for THIS company, so
    // row-level security there hides every row.
    const theirDatabase = neonDatabase(
      other().label === "B (dedicated)" ? env.TENANT_DB_ENTERPRISE.connectionString : env.HYPERDRIVE.connectionString,
    );
    const counts = await theirDatabase.forTenant({ orgId: self().orgId }, (query) =>
      query<{ sales: number; customers: number; settings: number }>(
        `SELECT (SELECT count(*) FROM sales)::int AS sales,
                (SELECT count(*) FROM customers)::int AS customers,
                (SELECT count(*) FROM company_settings)::int AS settings`,
      ),
    );
    expect(counts).toEqual([{ sales: 0, customers: 0, settings: 0 }]);
    // Positive control: the owner sees the other company's rows in that database.
    const [owner] = await ownerRows<{ n: number }>("SELECT count(*)::int AS n FROM sales WHERE org_id = $1", [other().orgId], other().ownerUrl);
    expect(owner?.n).toBeGreaterThan(0);
  });

  it("writing a row for the other company is refused by the policy, even with the right keys", async () => {
    const attempt = workerDatabase().forTenant(
      routedTenant(self()),
      async (query) => {
        await query(
          `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
           VALUES ($1, 'USD', 1, 0, 'cross-tenant') ON CONFLICT (org_id) DO UPDATE SET sales_threshold = 0`,
          [other().orgId],
        );
        throw new Error("LEAK: a settings row for the other company was accepted");
      },
      { write: true },
    );
    await expect(attempt).rejects.toThrow(/row-level security policy/);
  });
});
