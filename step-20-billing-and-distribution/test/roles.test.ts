import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { neonDatabase, newClient } from "../src/db";
import { ownerRows } from "./owner";

// The connector role, stockroom_app (migration 0005), is the only role the
// Worker signs in as. These tests prove it is least-privilege: no BYPASSRLS
// (which would skip every row-level security policy), no way to change the
// schema, and only the table rights the tools need.
//
// The owner connection reads the catalog; the HYPERDRIVE connection is the
// one the Worker itself uses, so the live attempts below run with exactly the
// deployed Worker's rights.

const ROLE = "stockroom_app";
const asOwner = <R extends Record<string, unknown>>(sql: string, values: unknown[] = []) => ownerRows<R>(sql, values);

// The tables the tools read, the two create_order writes to, and the ones
// update_company_settings and update_company_playbook upsert into.
const READABLE = [
  "public.audit_log",
  "public.categories",
  "public.checkout_sessions",
  "public.companies",
  "public.company_plans",
  "public.company_playbooks",
  "public.company_sales_targets",
  "public.company_settings",
  "public.customers",
  "public.event_outbox",
  "public.import_rows",
  "public.imports",
  "public.policy_documents",
  "public.policy_passages",
  "public.products",
  "public.report_tasks",
  "public.sale_lines",
  "public.sales",
  "public.sales_reports",
  "public.stripe_events",
  "staging.flat_sales",
  "staging.sale_lines_1nf",
  "staging.sale_lines_2nf",
  "staging.sales_2nf",
];
// add_policy_document (migration 0009) inserts a document and its passages,
// and deletes the old document, whose passages go with it by ON DELETE CASCADE.
// bulk_import_orders adds an import and the consumer updates its status and
// adds its rows' results (migration 0012). start_sales_report adds a report
// and the report Workflow updates it (migration 0013); generate_sales_report
// adds a task beside it, which the run and tasks/cancel update (0014).
// set_sales_target upserts the target, and every order adds its events (0015).
// event_outbox isn't in UPDATABLE: the connector may update published_at only,
// never what an event says (tried below).
// The billing tables (0017): checkout_sessions isn't in UPDATABLE either, since
// only its subscription may be filled in, never whose session it is.
const WRITABLE = ["public.audit_log", "public.checkout_sessions", "public.company_plans", "public.company_playbooks", "public.company_sales_targets", "public.company_settings", "public.event_outbox", "public.import_rows", "public.imports", "public.policy_documents", "public.policy_passages", "public.report_tasks", "public.sale_lines", "public.sales", "public.sales_reports", "public.stripe_events"];
const UPDATABLE = ["public.company_plans", "public.company_playbooks", "public.company_sales_targets", "public.company_settings", "public.imports", "public.report_tasks", "public.sales_reports"];
const DELETABLE = ["public.policy_documents"];

describe("the stockroom_app connector role", () => {
  it("is the role the Worker signs in as through its HYPERDRIVE binding", async () => {
    const worker = neonDatabase(env.HYPERDRIVE.connectionString);
    const rows = await worker.forTenant({ orgId: "roles-test" }, (query) => query<{ who: string }>("SELECT current_user AS who"));
    expect(rows).toEqual([{ who: ROLE }]);
  });

  it("has no BYPASSRLS, and no superuser, role, database or replication powers", async () => {
    const rows = await asOwner(
      `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolinherit, rolcanlogin
       FROM pg_roles WHERE rolname = $1`,
      [ROLE],
    );
    // rolbypassrls is the one that matters most: if it were true, every
    // row-level security policy would be skipped for the Worker.
    expect(rows).toEqual([
      {
        rolbypassrls: false,
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolinherit: false,
        rolcanlogin: true,
      },
    ]);
  });

  it("belongs to no other role, so it inherits nothing (not neon_superuser, not the owner)", async () => {
    const rows = await asOwner(
      `SELECT g.rolname AS member_of
       FROM pg_auth_members AS m
       JOIN pg_roles AS r ON r.oid = m.member
       JOIN pg_roles AS g ON g.oid = m.roleid
       WHERE r.rolname = $1`,
      [ROLE],
    );
    expect(rows).toEqual([]);
  });

  it("can't create anything in either schema", async () => {
    const rows = await asOwner<{ schema: string; can_create: boolean; can_use: boolean }>(
      `SELECT s AS schema, has_schema_privilege($1, s, 'CREATE') AS can_create, has_schema_privilege($1, s, 'USAGE') AS can_use
       FROM unnest(ARRAY['public', 'staging']) AS s ORDER BY s`,
      [ROLE],
    );
    expect(rows).toEqual([
      { schema: "public", can_create: false, can_use: true },
      { schema: "staging", can_create: false, can_use: true },
    ]);
  });

  it("holds exactly the table rights the tools need: read the business tables, add orders, nothing else", async () => {
    // Every table in both schemas, so a table added later shows up here too.
    const rows = await asOwner<{ table: string; privilege: string }>(
      `SELECT format('%s.%s', n.nspname, c.relname) AS "table", p AS privilege
       FROM pg_class AS c
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p
       WHERE n.nspname IN ('public', 'staging')
         AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND has_table_privilege($1, c.oid, p)
       ORDER BY 1, 2`,
      [ROLE],
    );
    const expected = [
      ...READABLE.map((table) => ({ table, privilege: "SELECT" })),
      ...WRITABLE.map((table) => ({ table, privilege: "INSERT" })),
      ...UPDATABLE.map((table) => ({ table, privilege: "UPDATE" })),
      ...DELETABLE.map((table) => ({ table, privilege: "DELETE" })),
    ].sort((a, b) => a.table.localeCompare(b.table) || a.privilege.localeCompare(b.privilege));
    expect(rows).toEqual(expected);
  });

  describe("tried for real, as the Worker", () => {
    // A read-write transaction on the Worker's own connection, rolled back
    // after each attempt so nothing is ever kept.
    const client = newClient(env.HYPERDRIVE.connectionString, "the connector role tests");
    beforeAll(() => client.connect());
    afterAll(() => client.end());

    async function attempt(sql: string): Promise<string | undefined> {
      await client.query("BEGIN");
      try {
        await client.query(sql);
        return undefined;
      } catch (error) {
        return (error as { code?: string }).code;
      } finally {
        await client.query("ROLLBACK");
      }
    }

    // 42501 is Postgres's insufficient_privilege error.
    it.each([
      ["create a table", "CREATE TABLE public.should_not_exist (id integer)"],
      ["create a table in staging", "CREATE TABLE staging.should_not_exist (id integer)"],
      ["change a table", "ALTER TABLE public.sales ADD COLUMN should_not_exist integer"],
      ["drop a table", "DROP TABLE public.sale_lines"],
      ["delete orders", "DELETE FROM public.sales"],
      ["delete a company's settings", "DELETE FROM public.company_settings"],
      ["delete a company's playbook", "DELETE FROM public.company_playbooks"],
      ["delete single policy rules (only whole documents, through the cascade)", "DELETE FROM public.policy_passages"],
      ["edit a policy rule in place", "UPDATE public.policy_passages SET content = 'x'"],
      ["rewrite an event", "UPDATE public.event_outbox SET data = '{}'"],
      ["move an event to another place in the stream", "UPDATE public.event_outbox SET seq = 1"],
      ["delete an event", "DELETE FROM public.event_outbox"],
      ["give a payment page to another company", "UPDATE public.checkout_sessions SET org_id = 'x'"],
      ["change which plan a payment page was for", "UPDATE public.checkout_sessions SET plan = 'team'"],
      ["forget a Stripe event", "DELETE FROM public.stripe_events"],
      ["delete a sales target", "DELETE FROM public.company_sales_targets"],
      ["change prices", "UPDATE public.products SET list_price = 0"],
      ["empty a table with TRUNCATE", "TRUNCATE public.sale_lines"],
      ["add a product", "INSERT INTO public.products (org_id, name, category_id, list_price) VALUES ('x', 'x', 1, 1)"],
      ["read the migration record", "SELECT * FROM public.schema_migrations"],
    ])("may not %s", async (_what, sql) => {
      expect(await attempt(sql)).toBe("42501");
    });
  });
});
