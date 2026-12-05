import type { ClientBase } from "pg";

// Copies a demo company's data into a real company, and removes it again.
// Used by the seed script (scripts/seed-demo.ts), so a signed-in account sees
// sales in Claude, and by the tests, which give each new test company a copy.
//
// It copies both designs, so every tool has data:
// - the normalized tables (companies, categories, customers, products, sales,
//   sale_lines), for answer_business_question and describe_schema;
// - the staging tables (flat_sales and the 1NF and 2NF steps), for
//   compare_designs.
//
// New rows get new IDs, so the copy matches rows by their natural keys
// (category and product names, customer email, order number), which are
// unique within a company. Everything runs in one transaction: either the
// whole copy lands or none of it does.

export const DEMO_COMPANIES = ["demo-harbor-supply", "demo-cedar-grocers"] as const;
export type DemoCompany = (typeof DEMO_COMPANIES)[number];

export class SeedError extends Error {}

// $1 the demo company, $2 the target company. (Postgres refuses a parameter
// a statement doesn't use, so each list gets exactly the values it needs.)
const COPY_NORMALIZED = [
  `INSERT INTO categories (org_id, name) SELECT $2, name FROM categories WHERE org_id = $1`,
  `INSERT INTO customers (org_id, name, email, city) SELECT $2, name, email, city FROM customers WHERE org_id = $1`,
  `INSERT INTO products (org_id, name, category_id, list_price)
     SELECT $2, p.name, tc.category_id, p.list_price
     FROM products AS p
     JOIN categories AS sc ON sc.org_id = p.org_id AND sc.category_id = p.category_id
     JOIN categories AS tc ON tc.org_id = $2 AND tc.name = sc.name
     WHERE p.org_id = $1`,
  `INSERT INTO sales (org_id, order_ref, sale_date, customer_id)
     SELECT $2, s.order_ref, s.sale_date, tcu.customer_id
     FROM sales AS s
     JOIN customers AS scu ON scu.org_id = s.org_id AND scu.customer_id = s.customer_id
     JOIN customers AS tcu ON tcu.org_id = $2 AND tcu.email = scu.email
     WHERE s.org_id = $1`,
  `INSERT INTO sale_lines (org_id, sale_id, line_no, product_id, quantity, unit_price)
     SELECT $2, ts.sale_id, l.line_no, tp.product_id, l.quantity, l.unit_price
     FROM sale_lines AS l
     JOIN sales    AS ss ON ss.org_id = l.org_id AND ss.sale_id = l.sale_id
     JOIN sales    AS ts ON ts.org_id = $2 AND ts.order_ref = ss.order_ref
     JOIN products AS sp ON sp.org_id = l.org_id AND sp.product_id = l.product_id
     JOIN products AS tp ON tp.org_id = $2 AND tp.name = sp.name
     WHERE l.org_id = $1`,
];

// $1 the demo company, $2 the target company, and for the first two, $3 how
// far to move row numbers: flat_sales.row_no is unique across the whole table
// (it is the spreadsheet's row number), so the copies are numbered after the
// last row there is.
const COPY_STAGING = [
  `INSERT INTO staging.flat_sales
     (row_no, org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
     SELECT row_no + $3, $2, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
     FROM staging.flat_sales WHERE org_id = $1`,
  `INSERT INTO staging.sale_lines_1nf
     (org_id, order_ref, line_no, source_row_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
     SELECT $2, order_ref, line_no, source_row_no + $3, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
     FROM staging.sale_lines_1nf WHERE org_id = $1`,
  `INSERT INTO staging.sales_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
     SELECT $2, order_ref, order_date, customer_name, customer_email, customer_city
     FROM staging.sales_2nf WHERE org_id = $1`,
  `INSERT INTO staging.sale_lines_2nf (org_id, order_ref, line_no, product_name, category, unit_price, quantity)
     SELECT $2, order_ref, line_no, product_name, category, unit_price, quantity
     FROM staging.sale_lines_2nf WHERE org_id = $1`,
];

// Children before parents, so no foreign key blocks a delete. Deleting the
// sales removes their lines too (ON DELETE CASCADE).
const REMOVE = [
  `DELETE FROM staging.sale_lines_2nf WHERE org_id = $1`,
  `DELETE FROM staging.sales_2nf      WHERE org_id = $1`,
  `DELETE FROM staging.sale_lines_1nf WHERE org_id = $1`,
  `DELETE FROM staging.flat_sales     WHERE org_id = $1`,
  `DELETE FROM sales      WHERE org_id = $1`,
  `DELETE FROM products   WHERE org_id = $1`,
  `DELETE FROM customers  WHERE org_id = $1`,
  `DELETE FROM categories WHERE org_id = $1`,
  `DELETE FROM companies  WHERE org_id = $1`,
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
    // Stops two copies running at once from picking the same row numbers.
    await client.query("LOCK TABLE staging.flat_sales IN SHARE ROW EXCLUSIVE MODE");

    const source = await client.query("SELECT 1 FROM companies WHERE org_id = $1", [from]);
    if (source.rowCount === 0) throw new SeedError(`The demo company ${from} isn't in this database. Run the migrations on this branch first.`);
    const existing = await client.query(
      "SELECT 1 FROM companies WHERE org_id = $1 UNION ALL SELECT 1 FROM staging.flat_sales WHERE org_id = $1 LIMIT 1",
      [to],
    );
    if ((existing.rowCount ?? 0) > 0) {
      throw new SeedError(`Company ${to} already has sales data here, so nothing was copied. Remove it first (--remove) if you want a fresh copy.`);
    }

    await client.query("INSERT INTO companies (org_id, name) VALUES ($1, $2)", [to, name]);
    for (const step of COPY_NORMALIZED) await client.query(step, [from, to]);
    const last = await client.query<{ last: number }>("SELECT coalesce(max(row_no), 0)::int AS last FROM staging.flat_sales");
    const shift = last.rows[0]?.last ?? 0;
    for (const step of COPY_STAGING) await client.query(step, step.includes("$3") ? [from, to, shift] : [from, to]);

    return counts(client, to);
  });
}

export async function removeCompanyData(client: ClientBase, orgId: string): Promise<CopyResult> {
  checkTarget(orgId);
  return inTransaction(client, async () => {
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
