import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { neonDatabase, newClient } from "../src/db";
import { COMPARISONS, QUESTIONS, SUMMARY_GROUPS } from "../src/sales/schema";
import { connectNewUser, mcpRequest } from "./helpers";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData, seedImport } from "./seed";

// The data matrix (book lesson 19.12): act as ONE company, through the same
// role and the same code the Worker uses, against every table and every tool,
// and check that only that company's rows ever come back.
//
// Company A is a signed-up user whose company holds a copy of Harbor Street
// Supplies; company B holds a copy of Cedar Lane Grocers. Each has names no
// other company uses (the markers below), so a leak shows up as text.
//
// Every check has a positive control: A must see ITS OWN rows. Without one, a
// query that sees nothing at all (no company set, a broken connection) would
// pass a "no B rows" check just as well as a correct one.
//
// What the matrix catches and what it can't is in NOTES.md ("Which check
// catches which bug").

const A_MARKERS = ["HS-1009", "Bilal Ahmed", "Stapler"];
const B_MARKERS = ["Usman Tariq", "Hina Raza", "hina.raza@example.com", "Zainab Ali", "Basmati rice", "Cooking oil", "CL-50"];
const B_EMAIL = "hina.raza@example.com";
const B_PRODUCT = "Basmati rice 5kg";
const A_EMAIL = "bilal.ahmed@example.com";
const A_PRODUCT = "Stapler";

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };

let token: string;
let orgA: string;
const orgB = `matrix-b-${crypto.randomUUID()}`;
let bImportId: string;

beforeAll(async () => {
  const a = await connectNewUser();
  [token, orgA] = [a.accessToken, a.orgId];
  await copyCompanyData("demo-harbor-supply", orgA);
  await copyCompanyData("demo-cedar-grocers", orgB);
  // Rows in the import tables (0012) too, for the positive controls.
  await seedImport(orgA);
  bImportId = await seedImport(orgB);
}, 120_000);

afterAll(async () => {
  for (const orgId of [orgA, orgB]) if (orgId) await deleteCompanyData(orgId);
}, 60_000);

function expectNoB(text: string, where: string): void {
  for (const marker of B_MARKERS) expect(text, `${where} showed company B's "${marker}"`).not.toContain(marker);
}

// ---- Tables -------------------------------------------------------------------

// Every table with an org_id column, from the catalog, so a table added later
// joins the matrix by itself.
async function businessTables(): Promise<string[]> {
  const rows = await ownerRows<{ name: string }>(`
    SELECT format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
    WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
    ORDER BY 1`);
  return rows.map((r) => r.name);
}

describe("data matrix: tables, as the connector role", () => {
  const database = () => neonDatabase(env.HYPERDRIVE.connectionString);

  it("covers every business table", async () => {
    // The ten from step 6, company_settings (0007), policy_documents and
    // policy_passages (0008), company_playbooks (0011), imports and
    // import_rows (0012), sales_reports (0013), report_tasks (0014), and
    // event_outbox and company_sales_targets (0015).
    // audit_log (0016). company_plans, checkout_sessions and stripe_events (0017).
    expect(await businessTables()).toHaveLength(24);
  });

  it("acting as one company, every table returns that company's rows, and only those", async () => {
    const tables = await businessTables();
    for (const orgId of [orgA, orgB]) {
      // One transaction per company, querying every table in it: the same
      // company setting and policies as one transaction per table, without
      // a new Neon connection for each (22 in a row outlasted the time limit).
      const seenByTable = await database().forTenant({ orgId }, async (query) => {
        const seen: Record<string, { org_id: string; rows: number }[]> = {};
        for (const table of tables) {
          seen[table] = await query<{ org_id: string; rows: number }>(`SELECT org_id, count(*)::int AS rows FROM ${table} GROUP BY org_id`);
        }
        return seen;
      });
      for (const table of tables) {
        const seen = seenByTable[table] ?? [];
        // Positive control first: the company sees its own copy.
        expect(seen, `${table} as ${orgId}`).toEqual([{ org_id: orgId, rows: expect.any(Number) }]);
        expect(seen[0]?.rows, `${table} as ${orgId}`).toBeGreaterThan(0);
      }
    }
  });

  it("with no company set, every table returns nothing (row-level security fails closed)", async () => {
    // The connector's own connection, in a transaction that never calls
    // set_config: what a query outside forTenant() would see.
    const client = newClient(env.HYPERDRIVE.connectionString, "the no-company check");
    await client.connect();
    try {
      await client.query("BEGIN READ ONLY");
      for (const table of await businessTables()) {
        const { rows } = await client.query<{ rows: number }>(`SELECT count(*)::int AS rows FROM ${table}`);
        expect(rows[0]?.rows, table).toBe(0);
      }
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      await client.end();
    }
  });

  it("the connector may insert into audit_log, the three billing tables, company_playbooks, company_sales_targets, company_settings, event_outbox, the two import tables, the two policy tables, report_tasks, sales, sale_lines and sales_reports only (each one is tried below)", async () => {
    const rows = await ownerRows<{ name: string }>(`
      SELECT format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
        AND has_table_privilege('stockroom_app', c.oid, 'INSERT')
      ORDER BY 1`);
    expect(rows.map((r) => r.name)).toEqual(["public.audit_log", "public.checkout_sessions", "public.company_plans", "public.company_playbooks", "public.company_sales_targets", "public.company_settings", "public.event_outbox", "public.import_rows", "public.imports", "public.policy_documents", "public.policy_passages", "public.report_tasks", "public.sale_lines", "public.sales", "public.sales_reports", "public.stripe_events"]);
  });

  it("acting as A, B's settings can't be changed: the update finds no row", async () => {
    // UPDATE has no WITH CHECK to fail here: USING hides B's row, so the
    // update matches nothing. The owner then confirms B's row is unchanged.
    const before = await ownerRows("SELECT currency, sales_threshold FROM company_settings WHERE org_id = $1", [orgB]);
    const changed = await database().forTenant(
      { orgId: orgA },
      (query) => query("UPDATE company_settings SET sales_threshold = 0 WHERE org_id = $1 RETURNING org_id", [orgB]),
      { write: true },
    );
    expect(changed).toEqual([]);
    expect(await ownerRows("SELECT currency, sales_threshold FROM company_settings WHERE org_id = $1", [orgB])).toEqual(before);
    expect(before).toHaveLength(1);
  });

  // Acting as A, try to write a row that belongs to B. WITH CHECK must refuse
  // it. The keys are B's real ones, so the foreign keys (which row-level
  // security doesn't apply to) are satisfied and only the policy can stop it.
  // If the insert ever succeeds, the transaction is still rolled back.
  const WRITES_AS_A = {
    sales: async (bRefs: BRefs) => ({
      sql: "INSERT INTO sales (org_id, order_ref, sale_date, customer_id) VALUES ($1, 'MATRIX-1', '2026-01-01', $2)",
      values: [orgB, bRefs.customer_id],
    }),
    sale_lines: async (bRefs: BRefs) => ({
      sql: "INSERT INTO sale_lines (org_id, sale_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 999, $3, 1, 1.00)",
      values: [orgB, bRefs.sale_id, bRefs.product_id],
    }),
    // An upsert, as update_company_settings writes. B already has a row, so
    // this would overwrite it if the policy let it through.
    company_settings: async () => ({
      sql: `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
            VALUES ($1, 'USD', 1, 0, 'matrix') ON CONFLICT (org_id) DO UPDATE SET sales_threshold = 0`,
      values: [orgB],
    }),
    // The same for the playbook (0011), as update_company_playbook writes.
    company_playbooks: async () => ({
      sql: `INSERT INTO company_playbooks (org_id, sales_targets, updated_by)
            VALUES ($1, ARRAY['matrix'], 'matrix') ON CONFLICT (org_id) DO UPDATE SET sales_targets = ARRAY['matrix']`,
      values: [orgB],
    }),
  };
  type BRefs = { customer_id: number; sale_id: number; product_id: number };
  // The import tables (0012): a new import for B, and a row result under B's
  // own import, which exists, so only the policy can refuse it.
  Object.assign(WRITES_AS_A, {
    imports: async () => ({
      sql: "INSERT INTO imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, $2, 'matrix', 1, 1)",
      values: [orgB, crypto.randomUUID()],
    }),
    import_rows: async () => ({
      sql: "INSERT INTO import_rows (org_id, import_id, row_no, ok, reason) VALUES ($1, $2, 99, false, 'matrix')",
      values: [orgB, bImportId],
    }),
  });
  // The reports table (0013): a report for B.
  Object.assign(WRITES_AS_A, {
    sales_reports: async () => ({
      sql: "INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, 'matrix', 2001)",
      values: [orgB, crypto.randomUUID()],
    }),
  });
  // The tasks table (0014): a task for B, on B's own seeded report, which
  // exists, so only the policy can refuse it.
  Object.assign(WRITES_AS_A, {
    report_tasks: async () => {
      const [bReport] = await ownerRows<{ id: string }>("SELECT report_id::text AS id FROM sales_reports WHERE org_id = $1 LIMIT 1", [orgB]);
      return {
        sql: "INSERT INTO report_tasks (org_id, task_id, from_month, to_month) VALUES ($1, $2, '2001-01', '2001-12')",
        values: [orgB, bReport?.id],
      };
    },
  });
  // The events tables (0015): an event in B's stream, and B's sales target.
  Object.assign(WRITES_AS_A, {
    event_outbox: async () => ({
      sql: "INSERT INTO event_outbox (org_id, seq, event_key, name, data, user_id, request_id) VALUES ($1, 999, 'matrix', 'order.created', '{}', 'matrix', 'matrix')",
      values: [orgB],
    }),
    company_sales_targets: async () => ({
      sql: `INSERT INTO company_sales_targets (org_id, monthly_target, updated_by)
            VALUES ($1, 1, 'matrix') ON CONFLICT (org_id) DO UPDATE SET monthly_target = 1`,
      values: [orgB],
    }),
  });
  // The audit log (0016): a false record in B's name.
  Object.assign(WRITES_AS_A, {
    audit_log: async () => ({
      sql: "INSERT INTO audit_log (org_id, actor, action, outcome, request_id) VALUES ($1, 'matrix', 'remove_member', 'ok', 'matrix')",
      values: [orgB],
    }),
  });
  // The billing tables (0017): a plan for B, a payment page A made that would
  // count for B, and an event marked as handled so B's real one is skipped.
  Object.assign(WRITES_AS_A, {
    company_plans: async () => ({
      sql: `INSERT INTO company_plans (org_id, plan, status, stripe_customer_id, stripe_subscription_id, last_event_at)
            VALUES ($1, 'free', 'canceled', 'cus_matrix', 'sub_matrix', now()) ON CONFLICT (org_id) DO UPDATE SET plan = 'free'`,
      values: [orgB],
    }),
    checkout_sessions: async () => ({
      sql: "INSERT INTO checkout_sessions (org_id, session_id, plan, created_by) VALUES ($1, 'cs_test_matrix', 'pro', 'matrix')",
      values: [orgB],
    }),
    stripe_events: async () => ({
      sql: "INSERT INTO stripe_events (org_id, event_id) VALUES ($1, 'evt_matrix')",
      values: [orgB],
    }),
  });
  // The two policy tables (migration 0009): a document for B, and a passage
  // under B's own "discounts" document, which exists, so only the policy can
  // refuse it.
  Object.assign(WRITES_AS_A, {
    policy_documents: async () => ({
      sql: "INSERT INTO policy_documents (org_id, document_id, title, file, content_hash) VALUES ($1, 'matrix', 'Matrix', 'matrix.md', repeat('0', 64))",
      values: [orgB],
    }),
    policy_passages: async () => ({
      sql: "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'discounts', 999, 'x', array_fill(0.1::real, ARRAY[1024])::vector, 'matrix')",
      values: [orgB],
    }),
  });

  for (const [table, write] of Object.entries(WRITES_AS_A)) {
    it(`acting as A, a row for B can't be written into ${table}`, async () => {
      const [bRefs] = await ownerRows<BRefs>(
        `SELECT (SELECT min(customer_id) FROM customers WHERE org_id = $1) AS customer_id,
                (SELECT min(sale_id) FROM sales WHERE org_id = $1) AS sale_id,
                (SELECT min(product_id) FROM products WHERE org_id = $1) AS product_id`,
        [orgB],
      );
      const { sql, values } = await write(bRefs as BRefs);
      const attempt = database().forTenant(
        { orgId: orgA },
        async (query) => {
          await query(sql, values);
          throw new Error(`LEAK: the ${table} row for B was accepted`);
        },
        { write: true },
      );
      await expect(attempt).rejects.toThrow(/row-level security policy/);
    });
  }
});

// ---- Tools --------------------------------------------------------------------

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  const message = (await response.json()) as { result?: ToolResult; error?: { message: string } };
  expect(message.error).toBeUndefined();
  return message.result as ToolResult;
}

async function ok(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await call(name, args);
  expect(result.isError, `${name}: ${result.content[0]?.text}`).toBeFalsy();
  return JSON.stringify(result);
}

describe("data matrix: every tool, through /mcp as company A", () => {
  it("lists exactly the tools this matrix covers", async () => {
    const response = await mcpRequest(token, "tools/list");
    const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
    // list_company_members, list_my_companies, invite_member and remove_member
    // read D1, not Neon; they are checked in auth.test.ts and
    // company-tools.test.ts. The settings tools are checked below. The draft
    // tools (step 11) keep the draft in the user's Durable Object; drafts.test.ts
    // and tenancy/user-state.test.ts check them, submit_draft's order included. The
    // event tools (step 15) are checked in tenancy/events.test.ts.
    expect(result.tools.map((t) => t.name).sort()).toEqual([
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
  });

  it("get_company_settings shows A's settings, not B's", async () => {
    // A's copy of Harbor has threshold 100.00; B's copy of Cedar has 50.00.
    const seen = await ok("get_company_settings");
    expect(seen).toContain('"sales_threshold":"100.00"');
    expect(seen).not.toContain('"sales_threshold":"50.00"');
  });

  it("list_audit_log shows A's entries, not B's", async () => {
    const [b] = await ownerRows<{ id: string }>("SELECT entry_id::text AS id FROM audit_log WHERE org_id = $1 LIMIT 1", [orgB]);
    expect(b).toBeDefined();
    const seen = await ok("list_audit_log", { limit: 50 });
    expectNoB(seen, "list_audit_log");
    expect(seen).not.toContain(orgB);
    // Positive control: A's own calls are in it.
    expect(seen).toContain("get_company_settings");
  });

  it("describe_schema counts A's rows only", async () => {
    const result = await call("describe_schema");
    expectNoB(JSON.stringify(result), "describe_schema");
    const tables = (result.structuredContent as { tables: { name: string; rows_for_your_company: number }[] }).tables;
    expect(tables.find((t) => t.name === "sales")?.rows_for_your_company).toBe(9);
  });

  for (const question of Object.keys(QUESTIONS)) {
    it(`answer_business_question ${question}`, async () => {
      expectNoB(await ok("answer_business_question", { question, limit: 50 }), question);
    });
  }

  it("answer_business_question shows A's own rows (positive control)", async () => {
    const seen =
      (await ok("answer_business_question", { question: "largest_orders", limit: 50 })) +
      (await ok("answer_business_question", { question: "top_products", limit: 50 }));
    for (const marker of A_MARKERS) expect(seen).toContain(marker);
  });

  for (const question of Object.keys(COMPARISONS)) {
    it(`compare_designs ${question}`, async () => {
      expectNoB(await ok("compare_designs", { question }), question);
    });
  }

  it("list_orders pages through A's nine orders and nothing else", async () => {
    const refs: string[] = [];
    let cursor: string | null = null;
    do {
      const result: ToolResult = await call("list_orders", { limit: 4, ...(cursor ? { cursor } : {}) });
      expect(result.isError, result.content[0]?.text).toBeFalsy();
      expectNoB(JSON.stringify(result), "list_orders");
      const page = result.structuredContent as { orders: { order_ref: string }[]; nextCursor: string | null };
      refs.push(...page.orders.map((o) => o.order_ref));
      cursor = page.nextCursor;
    } while (cursor && refs.length < 50);
    // Positive control: A's own orders come back, all of them.
    expect(refs).toHaveLength(9);
    expect(refs).toContain("HS-1009");
  });

  it("list_orders filtered by B's customer or product finds nothing", async () => {
    for (const args of [{ customer: "Hina" }, { customer: B_EMAIL }, { product: "Basmati" }]) {
      const result = await call("list_orders", args);
      expect((result.structuredContent as { orders: unknown[] }).orders, JSON.stringify(args)).toEqual([]);
    }
  });

  it("open_order_form offers A's customers and products and nothing of B's", async () => {
    const seen = await ok("open_order_form", {});
    expectNoB(seen, "open_order_form");
    // Positive control: A's own customer and product are on the form.
    expect(seen).toContain(A_EMAIL);
    expect(seen).toContain(A_PRODUCT);
  });

  for (const group_by of Object.keys(SUMMARY_GROUPS)) {
    it(`get_sales_summary by ${group_by}`, async () => {
      const seen = await ok("get_sales_summary", { group_by, limit: 50 });
      expectNoB(seen, `get_sales_summary ${group_by}`);
      expect(seen).toContain('"orders":9');
    });
  }

  it("get_sales_kpis counts A's orders only", async () => {
    const seen = await ok("get_sales_kpis", { from: "2026-01-01", to: "2026-12-31" });
    expectNoB(seen, "get_sales_kpis");
    expect(seen).toContain('"value":"460.25"');
  });

  it("create_order: B's customer reads exactly like a customer that doesn't exist", async () => {
    const order = (email: string) => ({ order_ref: `MX-${crypto.randomUUID().slice(0, 8)}`, customer_email: email, lines: [{ product: A_PRODUCT, quantity: 1 }] });
    const theirs = await call("create_order", order(B_EMAIL));
    const nobody = await call("create_order", order("nobody@example.com"));
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0]?.text.replace(B_EMAIL, "<email>")).toBe(nobody.content[0]?.text.replace("nobody@example.com", "<email>"));
  });

  it("create_order: B's product reads exactly like a product that doesn't exist, and lists only A's catalog", async () => {
    const order = (product: string) => ({ order_ref: `MX-${crypto.randomUUID().slice(0, 8)}`, customer_email: A_EMAIL, lines: [{ product, quantity: 1 }] });
    const theirs = await call("create_order", order(B_PRODUCT));
    const nothing = await call("create_order", order("No such thing"));
    expect(theirs.isError).toBe(true);
    const text = theirs.content[0]?.text ?? "";
    expect(text.replace(B_PRODUCT, "<product>")).toBe(nothing.content[0]?.text.replace("No such thing", "<product>"));
    expectNoB(text.replace(B_PRODUCT, ""), "create_order's catalog list");
    expect(text).toContain("Stapler");
  });

  it("create_order writes A's order as A, and A sees it", async () => {
    const ref = `MX-${crypto.randomUUID().slice(0, 8)}`;
    await ok("create_order", { order_ref: ref, customer_email: A_EMAIL, lines: [{ product: A_PRODUCT, quantity: 2 }] });
    const saved = await ownerRows<{ org_id: string }>("SELECT org_id FROM sales WHERE order_ref = $1", [ref]);
    expect(saved).toEqual([{ org_id: orgA }]);
  });
});
