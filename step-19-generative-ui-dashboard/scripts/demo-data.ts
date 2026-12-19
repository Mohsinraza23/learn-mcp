import type { ClientBase } from "pg";
import { setTenant } from "../src/db.ts";

// Copies a demo company's data into a real company, and removes it again.
// Used by the seed script (scripts/seed-demo.ts), so a signed-in account sees
// sales in Claude, and by the tests, which give each new test company a copy.
//
// It copies both designs, so every tool has data:
// - the normalized tables (companies, categories, customers, products, sales,
//   sale_lines), for the sales tools;
// - the staging tables (flat_sales and the 1NF and 2NF steps), for
//   compare_designs.
//
// Row-level security (migration 0006) applies here too: these scripts set the
// company with the same setTenant() the Worker uses, so they never rely on
// the owner role skipping the policies. A copy therefore runs in two phases,
// in ONE transaction, so either the whole copy lands or none of it does:
//   1. act as the demo company and read its rows;
//   2. act as the target company and write them, matched by their natural
//      keys (category and product names, customer email, order number),
//      because new rows get new IDs.
// No statement ever reads one company and writes another.

export const DEMO_COMPANIES = ["demo-harbor-supply", "demo-cedar-grocers"] as const;
export type DemoCompany = (typeof DEMO_COMPANIES)[number];

export class SeedError extends Error {}

type Rows = Record<string, unknown>[];

// Phase 1: what to read from the demo company ($1). Each query returns its
// rows as one JSON array, which phase 2 hands back to Postgres as a parameter.
const READ = {
  categories: "SELECT name FROM categories WHERE org_id = $1",
  customers: "SELECT name, email, city FROM customers WHERE org_id = $1",
  // The description and its embedding too (migration 0008). A vector is read
  // as text, '[0.1,...]', and cast back with ::vector when written.
  products: `SELECT p.name, c.name AS category, p.list_price,
                    p.description, p.description_embedding::text AS description_embedding, p.description_model
             FROM products AS p
             JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
             WHERE p.org_id = $1`,
  sales: `SELECT s.order_ref, s.sale_date, cu.email AS customer_email
          FROM sales AS s
          JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
          WHERE s.org_id = $1`,
  lines: `SELECT s.order_ref, l.line_no, p.name AS product, l.quantity, l.unit_price
          FROM sale_lines AS l
          JOIN sales    AS s ON s.org_id = l.org_id AND s.sale_id = l.sale_id
          JOIN products AS p ON p.org_id = l.org_id AND p.product_id = l.product_id
          WHERE l.org_id = $1`,
  // The staging tables, read whole (see WRITE_STAGING below).
  flat_sales: "SELECT * FROM staging.flat_sales WHERE org_id = $1",
  sale_lines_1nf: "SELECT * FROM staging.sale_lines_1nf WHERE org_id = $1",
  sales_2nf: "SELECT * FROM staging.sales_2nf WHERE org_id = $1",
  sale_lines_2nf: "SELECT * FROM staging.sale_lines_2nf WHERE org_id = $1",
  // The company's settings (migration 0007).
  settings: "SELECT currency, fiscal_year_start_month, sales_threshold FROM company_settings WHERE org_id = $1",
  // The company's playbook (migration 0011).
  playbook: "SELECT sales_targets, product_terms, sign_off_steps FROM company_playbooks WHERE org_id = $1",
  // The sales policies and their passages (migration 0008), embeddings
  // included, so a copied company can search at once without new embedding calls.
  policy_documents: "SELECT document_id, title, file, content_hash FROM policy_documents WHERE org_id = $1",
  policy_passages: "SELECT document_id, line, content, embedding::text AS embedding, embedding_model FROM policy_passages WHERE org_id = $1",
} as const;

// Phase 2: how to write the normalized rows into the target company ($1),
// from the JSON rows ($2). Every join is to the target company's own rows.
const WRITE: [keyof typeof READ, string][] = [
  ["categories", "INSERT INTO categories (org_id, name) SELECT $1, r.name FROM json_to_recordset($2::json) AS r(name text)"],
  [
    "customers",
    "INSERT INTO customers (org_id, name, email, city) SELECT $1, r.name, r.email, r.city FROM json_to_recordset($2::json) AS r(name text, email text, city text)",
  ],
  [
    "products",
    `INSERT INTO products (org_id, name, category_id, list_price, description, description_embedding, description_model)
     SELECT $1, r.name, c.category_id, r.list_price, r.description, r.description_embedding::vector, r.description_model
     FROM json_to_recordset($2::json)
       AS r(name text, category text, list_price numeric, description text, description_embedding text, description_model text)
     JOIN categories AS c ON c.org_id = $1 AND c.name = r.category`,
  ],
  [
    "sales",
    `INSERT INTO sales (org_id, order_ref, sale_date, customer_id)
     SELECT $1, r.order_ref, r.sale_date, cu.customer_id
     FROM json_to_recordset($2::json) AS r(order_ref text, sale_date date, customer_email text)
     JOIN customers AS cu ON cu.org_id = $1 AND cu.email = r.customer_email`,
  ],
  [
    "lines",
    `INSERT INTO sale_lines (org_id, sale_id, line_no, product_id, quantity, unit_price)
     SELECT $1, s.sale_id, r.line_no, p.product_id, r.quantity, r.unit_price
     FROM json_to_recordset($2::json) AS r(order_ref text, line_no integer, product text, quantity integer, unit_price numeric)
     JOIN sales    AS s ON s.org_id = $1 AND s.order_ref = r.order_ref
     JOIN products AS p ON p.org_id = $1 AND p.name = r.product`,
  ],
  [
    // A company that has already set its own settings keeps them.
    "settings",
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
     SELECT $1, r.currency, r.fiscal_year_start_month, r.sales_threshold, 'seed'
     FROM json_to_recordset($2::json) AS r(currency text, fiscal_year_start_month smallint, sales_threshold numeric)
     ON CONFLICT (org_id) DO NOTHING`,
  ],
  [
    // Likewise, a company that has saved its own playbook keeps it.
    "playbook",
    `INSERT INTO company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by)
     SELECT $1, r.sales_targets, r.product_terms, r.sign_off_steps, 'seed'
     FROM json_to_recordset($2::json) AS r(sales_targets text[], product_terms text[], sign_off_steps text[])
     ON CONFLICT (org_id) DO NOTHING`,
  ],
  [
    "policy_documents",
    `INSERT INTO policy_documents (org_id, document_id, title, file, content_hash)
     SELECT $1, r.document_id, r.title, r.file, r.content_hash
     FROM json_to_recordset($2::json) AS r(document_id text, title text, file text, content_hash text)`,
  ],
  [
    "policy_passages",
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, r.document_id, r.line, r.content, r.embedding::vector, r.embedding_model
     FROM json_to_recordset($2::json) AS r(document_id text, line integer, content text, embedding text, embedding_model text)`,
  ],
];

// The staging tables have no generated IDs, so their rows are copied whole,
// with org_id swapped for the target company in JavaScript ($1 is the JSON
// rows). Parents before children: flat_sales, then the 1NF lines that point
// at it; sales_2nf, then its lines.
const WRITE_STAGING: (keyof typeof READ)[] = ["flat_sales", "sale_lines_1nf", "sales_2nf", "sale_lines_2nf"];
const writeStaging = (table: string) =>
  `INSERT INTO staging.${table} SELECT * FROM json_populate_recordset(NULL::staging.${table}, $1::json)`;

// Children before parents, so no foreign key blocks a delete. Deleting the
// sales removes their lines too (ON DELETE CASCADE).
const REMOVE = [
  `DELETE FROM imports WHERE org_id = $1`, // and its import_rows (ON DELETE CASCADE)
  `DELETE FROM sales_reports WHERE org_id = $1`,
  `DELETE FROM staging.sale_lines_2nf WHERE org_id = $1`,
  `DELETE FROM staging.sales_2nf      WHERE org_id = $1`,
  `DELETE FROM staging.sale_lines_1nf WHERE org_id = $1`,
  `DELETE FROM staging.flat_sales     WHERE org_id = $1`,
  `DELETE FROM sales      WHERE org_id = $1`,
  `DELETE FROM products   WHERE org_id = $1`,
  `DELETE FROM customers  WHERE org_id = $1`,
  `DELETE FROM categories WHERE org_id = $1`,
  `DELETE FROM policy_documents WHERE org_id = $1`, // and its passages (ON DELETE CASCADE)
  `DELETE FROM companies  WHERE org_id = $1`,
  `DELETE FROM company_settings WHERE org_id = $1`,
  `DELETE FROM company_playbooks WHERE org_id = $1`,
  `DELETE FROM event_outbox WHERE org_id = $1`,
  `DELETE FROM company_sales_targets WHERE org_id = $1`,
];

export interface CopyResult {
  sales: number;
  lines: number;
  flatRows: number;
}

// The target can't be a demo company, and must have no data yet, so running
// the seed twice never doubles the numbers.
export async function copyDemoCompany(client: ClientBase, from: DemoCompany, to: string, name: string): Promise<CopyResult> {
  if (!DEMO_COMPANIES.includes(from)) throw new SeedError(`${from} is not a demo company. Use one of: ${DEMO_COMPANIES.join(", ")}.`);
  checkTarget(to);
  if (name.trim() === "") throw new SeedError("The company name can't be empty.");

  return inTransaction(client, async () => {
    // Phase 1: as the demo company.
    await setTenant(client, from);
    const source = await client.query("SELECT 1 FROM companies WHERE org_id = $1", [from]);
    if (source.rowCount === 0) throw new SeedError(`The demo company ${from} isn't in this database. Run the migrations on this branch first.`);
    const rows = {} as Record<keyof typeof READ, Rows>;
    for (const [table, sql] of Object.entries(READ) as [keyof typeof READ, string][]) {
      const result = await client.query<{ rows: Rows }>(`SELECT coalesce(json_agg(t), '[]'::json) AS rows FROM (${sql}) AS t`, [from]);
      rows[table] = result.rows[0]?.rows ?? [];
    }

    // Phase 2: as the target company. A second set_config in the same
    // transaction replaces the first.
    await setTenant(client, to);
    const existing = await client.query(
      "SELECT 1 FROM companies WHERE org_id = $1 UNION ALL SELECT 1 FROM staging.flat_sales WHERE org_id = $1 LIMIT 1",
      [to],
    );
    if ((existing.rowCount ?? 0) > 0) {
      throw new SeedError(`Company ${to} already has sales data here, so nothing was copied. Remove it first (--remove) if you want a fresh copy.`);
    }
    await client.query("INSERT INTO companies (org_id, name) VALUES ($1, $2)", [to, name]);
    for (const [table, sql] of WRITE) await client.query(sql, [to, JSON.stringify(rows[table])]);
    for (const table of WRITE_STAGING) {
      await client.query(writeStaging(table), [JSON.stringify(rows[table].map((row) => ({ ...row, org_id: to })))]);
    }
    return counts(client, to);
  });
}

export async function removeCompanyData(client: ClientBase, orgId: string): Promise<CopyResult> {
  checkTarget(orgId);
  return inTransaction(client, async () => {
    await setTenant(client, orgId);
    const before = await counts(client, orgId);
    for (const step of REMOVE) await client.query(step, [orgId]);
    return before;
  });
}

// Refuses the demo companies, so a mistake can never change the data the
// tests and the comparisons rely on.
function checkTarget(orgId: string): void {
  if (orgId.trim() === "") throw new SeedError("Give the organization ID of your company.");
  if (orgId.startsWith("demo-")) throw new SeedError(`${orgId} is a demo company. The seed only copies into, or removes, a real company.`);
}

async function counts(client: ClientBase, orgId: string): Promise<CopyResult> {
  const { rows } = await client.query<CopyResult>(
    `SELECT (SELECT count(*) FROM sales WHERE org_id = $1)::int              AS "sales",
            (SELECT count(*) FROM sale_lines WHERE org_id = $1)::int         AS "lines",
            (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1)::int AS "flatRows"`,
    [orgId],
  );
  return rows[0] ?? { sales: 0, lines: 0, flatRows: 0 };
}

async function inTransaction<T>(client: ClientBase, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
