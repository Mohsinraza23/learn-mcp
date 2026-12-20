import { env } from "cloudflare:workers";
import { copyDemoCompany, removeCompanyData, type DemoCompany } from "../scripts/demo-data";
import { newClient } from "../src/db";

// Gives a test company a copy of a demo company's data, through the same code
// as the seed script (scripts/demo-data.ts), so the tests check that too.
// Each test user signs up through the Worker and gets a brand-new company with
// a random Better Auth organization ID and no sales.
//
// ownerUrl picks the database: the shared one by default, or
// env.TEST_ENTERPRISE_OWNER_DATABASE_URL for a company on the dedicated tier.

// It is put on the Team plan too (step 20), so the tests of earlier steps meet no
// monthly limit. test/billing.test.ts tests the limits.
export async function copyCompanyData(from: DemoCompany, to: string, ownerUrl: string = env.TEST_OWNER_DATABASE_URL): Promise<unknown> {
  const copied = await withClient(ownerUrl, "copying demo data for a test", (client) => copyDemoCompany(client, from, to, `${from} (test copy)`));
  await putOnPlan(to, "team", ownerUrl);
  return copied;
}

// As if Stripe had said so long ago, so every event a test sends is newer.
export function putOnPlan(orgId: string, plan: "free" | "pro" | "team", ownerUrl: string = env.TEST_OWNER_DATABASE_URL): Promise<unknown> {
  return withClient(ownerUrl, "setting a test company's plan", (client) =>
    client.query(
      `INSERT INTO company_plans (org_id, plan, status, stripe_customer_id, stripe_subscription_id, last_event_at)
       VALUES ($1, $2, CASE WHEN $2 = 'free' THEN 'canceled' ELSE 'active' END, 'cus_' || $1, 'sub_' || $1, 'epoch')
       ON CONFLICT (org_id) DO UPDATE SET plan = excluded.plan, status = excluded.status, stripe_customer_id = excluded.stripe_customer_id,
         stripe_subscription_id = excluded.stripe_subscription_id, last_event_at = 'epoch'`,
      [orgId, plan],
    ),
  );
}

export function deleteCompanyData(orgId: string, ownerUrl: string = env.TEST_OWNER_DATABASE_URL): Promise<unknown> {
  return withClient(ownerUrl, "deleting a test company's data", async (client) => {
    // The script leaves these: removing demo data must not forget a payment.
    for (const table of ["company_plans", "checkout_sessions", "stripe_events"]) await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    return removeCompanyData(client, orgId);
  });
}

// One finished import with one imported row, and one published sales report,
// plus one event and a monthly sales target (0015), so the tables of migrations
// 0012 to 0015 have rows for the company too, and the positive controls of the
// data matrix and the cross-tenant suite can check every table, these included.
// The event is already published, so the publisher never picks it up.
export function seedImport(orgId: string, ownerUrl: string = env.TEST_OWNER_DATABASE_URL): Promise<string> {
  const importId = crypto.randomUUID();
  return withClient(ownerUrl, "adding a test import", async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await client.query(
        "INSERT INTO imports (org_id, import_id, started_by, status, total_rows, total_batches, finished_at) VALUES ($1, $2, 'seed', 'done', 1, 1, now())",
        [orgId, importId],
      );
      await client.query("INSERT INTO import_rows (org_id, import_id, row_no, ok, order_ref) VALUES ($1, $2, 2, true, 'SEED-1')", [orgId, importId]);
      // A finished report, so it never blocks a test from starting one for a year.
      const reportId = crypto.randomUUID();
      await client.query(
        "INSERT INTO sales_reports (org_id, report_id, started_by, year, status, approved_by, published_at) VALUES ($1, $2, 'seed', 2000, 'published', 'seed', now())",
        [orgId, reportId],
      );
      // ...started as a task (migration 0014).
      await client.query("INSERT INTO report_tasks (org_id, task_id, from_month, to_month) VALUES ($1, $2, '2000-01', '2000-12')", [orgId, reportId]);
      await client.query(
        `INSERT INTO event_outbox (org_id, seq, event_key, name, data, user_id, request_id, published_at)
         SELECT $1, coalesce(max(seq), 0) + 1, 'seed', 'order.created',
                '{"order_ref": "SEED-1", "customer_name": "Seed", "total": "1.00", "currency": null, "sale_date": "2000-01-01"}', 'seed', 'seed', now()
         FROM event_outbox WHERE org_id = $1`,
        [orgId],
      );
      await client.query("INSERT INTO audit_log (org_id, actor, action, outcome, request_id) VALUES ($1, 'seed', 'list_orders', 'ok', 'seed')", [orgId]);
      // Far out of reach, so no test's order ever meets it.
      await client.query("INSERT INTO company_sales_targets (org_id, monthly_target, updated_by) VALUES ($1, 9999999999.99, 'seed')", [orgId]);
      // An unpaid payment page and a handled event (0017). The plan is there already.
      await client.query("INSERT INTO checkout_sessions (org_id, session_id, plan, created_by, created_at) VALUES ($1, 'cs_test_' || $2::text, 'pro', 'seed', '2000-01-01')", [orgId, importId.replaceAll("-", "")]);
      await client.query("INSERT INTO stripe_events (org_id, event_id) VALUES ($1, 'evt_seed')", [orgId]);
      await client.query("COMMIT");
      return importId;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

async function withClient<T>(url: string, purpose: string, work: (client: ReturnType<typeof newClient>) => Promise<T>): Promise<T> {
  const client = newClient(url, purpose);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
