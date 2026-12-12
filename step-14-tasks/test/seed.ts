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

export function copyCompanyData(from: DemoCompany, to: string, ownerUrl: string = env.TEST_OWNER_DATABASE_URL): Promise<unknown> {
  return withClient(ownerUrl, "copying demo data for a test", (client) => copyDemoCompany(client, from, to, `${from} (test copy)`));
}

export function deleteCompanyData(orgId: string, ownerUrl: string = env.TEST_OWNER_DATABASE_URL): Promise<unknown> {
  return withClient(ownerUrl, "deleting a test company's data", (client) => removeCompanyData(client, orgId));
}

// One finished import with one imported row, and one published sales report,
// so the tables of migrations 0012 to 0014 have rows for the company too,
// and the positive controls of the data matrix and the cross-tenant suite can
// check every table, these four included.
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
