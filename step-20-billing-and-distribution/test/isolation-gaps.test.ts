import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeError, newClient } from "../src/db";
import { recoverable, TRY_AGAIN } from "../src/errors";
import { ownerRows } from "./owner";
import { unusedCompanyDeps } from "./fakes";
import type { ServerContext } from "@modelcontextprotocol/server";

// Row-level security filters rows. Book lesson 19.10 lists what it does NOT
// cover; each test here closes one of those gaps and fails if it reopens.
// (The data matrix, test/data-matrix.test.ts, tries the rows themselves.)

const CONNECTOR = "stockroom_app";
const POLICY = "(org_id = current_setting('app.tenant_id'::text, true))";

// Every table that holds company data: any table in public or staging with an
// org_id column, found in the catalog, so a table added later is included.
const BUSINESS_TABLES = `
  SELECT format('%I.%I', n.nspname, c.relname) AS name, c.oid
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
  WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')`;

describe("row-level security is on, forced and correct on every business table", () => {
  it("finds the twenty-four business tables (step 6's ten, company_settings, the two policy tables of 0008, company_playbooks of 0011, the two import tables of 0012, sales_reports of 0013 report_tasks of 0014, and event_outbox and company_sales_targets of 0015, audit_log of 0016, and the three billing tables of 0017; the tenants registry is in D1)", async () => {
    const tables = await ownerRows<{ name: string }>(`SELECT name FROM (${BUSINESS_TABLES}) AS t ORDER BY name`);
    expect(tables.map((t) => t.name)).toEqual([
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
    ]);
  });

  it("has ENABLE and FORCE, and exactly one policy, for all roles and commands, with the same USING and WITH CHECK", async () => {
    const rows = await ownerRows<{ name: string; enabled: boolean; forced: boolean; policies: unknown }>(`
      SELECT t.name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
             (SELECT coalesce(json_agg(json_build_object(
                       'name', p.policyname, 'permissive', p.permissive, 'roles', p.roles,
                       'cmd', p.cmd, 'using', p.qual, 'check', p.with_check)), '[]'::json)
              FROM pg_policies AS p
              WHERE format('%I.%I', p.schemaname, p.tablename) = format('%I.%I', n.nspname, c.relname)) AS policies
      FROM (${BUSINESS_TABLES}) AS t
      JOIN pg_class AS c ON c.oid = t.oid
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      ORDER BY t.name`);
    expect(rows).toHaveLength(24);
    for (const row of rows) {
      expect(row, row.name).toEqual({
        name: row.name,
        enabled: true,
        forced: true,
        policies: [{ name: "tenant_isolation", permissive: "PERMISSIVE", roles: ["public"], cmd: "ALL", using: POLICY, check: POLICY }],
      });
    }
  });
});

describe("what row-level security doesn't cover (19.10)", () => {
  it("TRUNCATE: neither the owner nor the connector may empty a table, because no policy would stop it", async () => {
    const [{ owner } = { owner: "" }] = await ownerRows<{ owner: string }>("SELECT current_user AS owner");
    const rows = await ownerRows<{ role: string; table: string }>(
      `SELECT r AS role, format('%I.%I', n.nspname, c.relname) AS "table"
       FROM pg_class AS c
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY[$1, $2]) AS r
       WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
         AND has_table_privilege(r, c.oid, 'TRUNCATE')`,
      [owner, CONNECTOR],
    );
    expect(rows).toEqual([]);
  });

  it("SECURITY DEFINER: the connector can call one only, because such a function runs with its owner's rights and skips every policy", async () => {
    const rows = await ownerRows(
      `SELECT p.oid::regprocedure::text AS fn, p.prorettype::regtype::text AS returns, p.proretset AS many, p.provolatile::text AS volatility, p.proconfig AS config
       FROM pg_proc AS p
       JOIN pg_namespace AS n ON n.oid = p.pronamespace
       WHERE p.prosecdef
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_schema_privilege($1, n.oid, 'USAGE')
         AND has_function_privilege($1, p.oid, 'EXECUTE')`,
      [CONNECTOR],
    );
    // Stripe's webhook has no signed-in user, so step 20 gives it one narrow
    // lookup (0017): one text, the company's ID. It only reads (stable), and its
    // search path is empty. Anything added to this list needs the same care.
    expect(rows).toEqual([{ fn: "company_of_checkout(text,text)", returns: "text", many: false, volatility: "s", config: ['search_path=""'] }]);
  });

  it("views: the connector can read none that isn't security_invoker, and no materialized view, because both would skip its policies", async () => {
    const rows = await ownerRows<{ relation: string; kind: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS relation, c.relkind::text AS kind
       FROM pg_class AS c
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('v', 'm')
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_schema_privilege($1, n.oid, 'USAGE')
         AND has_table_privilege($1, c.oid, 'SELECT')
         AND (c.relkind = 'm' OR NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'] OR c.reloptions @> ARRAY['security_invoker=on'], false))`,
      [CONNECTOR],
    );
    expect(rows).toEqual([]);
  });

  it("functions created later are not callable by everyone by default", async () => {
    // pg_default_acl holds ALTER DEFAULT PRIVILEGES. A row for functions ('f')
    // with no PUBLIC entry means new functions start with no EXECUTE for PUBLIC.
    const rows = await ownerRows<{ acl: string[] }>(
      "SELECT defaclacl::text[] AS acl FROM pg_default_acl WHERE defaclobjtype = 'f' AND defaclnamespace = 0 AND defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)",
    );
    expect(rows).toHaveLength(1);
    // A PUBLIC entry is written "=X/owner"; there must be none.
    expect((rows[0]?.acl ?? []).some((entry) => entry.startsWith("="))).toBe(false);
  });

  it("the company is in every key: staging.flat_sales is keyed on (org_id, row_no), and the 1NF link includes org_id", async () => {
    const rows = await ownerRows<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid IN ('staging.flat_sales'::regclass, 'staging.sale_lines_1nf'::regclass) AND contype IN ('p', 'f')
       ORDER BY 1`,
    );
    expect(rows.map((r) => r.def)).toEqual([
      "FOREIGN KEY (org_id, source_row_no) REFERENCES staging.flat_sales(org_id, row_no)",
      "PRIMARY KEY (org_id, order_ref, line_no)",
      "PRIMARY KEY (org_id, row_no)",
    ]);
  });
});

describe("no rows in logs or errors (19.10)", () => {
  afterEach(() => vi.restoreAllMocks());

  // A real Postgres error that quotes row values: a duplicate key, made as the
  // owner inside a transaction that is always rolled back.
  async function realDuplicateKeyError(): Promise<unknown> {
    const client = newClient(env.TEST_OWNER_DATABASE_URL, "the log test");
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO companies (org_id, name) VALUES ('secret-company-b', 'Secret Co')");
      await client.query("INSERT INTO companies (org_id, name) VALUES ('secret-company-b', 'Secret Co')");
      return undefined;
    } catch (error) {
      return error;
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      await client.end();
    }
  }

  it("describeError keeps the kind of error and drops the values Postgres quoted", async () => {
    const error = await realDuplicateKeyError();
    // Postgres really does quote the row: this is what must stay out of logs.
    expect((error as { detail?: string }).detail).toContain("secret-company-b");
    const described = describeError(error);
    expect(described).toMatchObject({ code: "23505", constraint: "companies_pkey", table: "companies" });
    expect(JSON.stringify(described)).not.toContain("secret-company-b");
  });

  it("a failing tool logs no row values and tells the model none either", async () => {
    const error = await realDuplicateKeyError();
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args));
    const handler = recoverable({ ...unusedCompanyDeps.call, requestId: "req-1", orgId: "org-a", userId: "user-a" }, "some_tool", TRY_AGAIN, async () => {
      throw error;
    });
    const result = await handler(undefined, {} as ServerContext);
    // The call's one log line, at the error level: who and which tool, and the
    // kind of error, but no row values.
    expect(logged).toHaveLength(1);
    expect(logged[0]?.[0]).toMatchObject({ event: "tool_call", requestId: "req-1", orgId: "org-a", userId: "user-a", tool: "some_tool", outcome: "failed" });
    expect(JSON.stringify(logged)).toContain("23505");
    expect(JSON.stringify(logged)).not.toContain("secret-company-b");
    expect(JSON.stringify(result)).not.toContain("secret-company-b");
    expect(result).toMatchObject({ isError: true });
  });
});
