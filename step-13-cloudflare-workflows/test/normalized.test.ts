import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { newClient } from "../src/db";
import { ownerRows } from "./owner";

// The normalized tables from migrations 0002 to 0004, on this run's own
// freshly migrated database. Tests that change data do it inside a
// transaction and roll it back, so every test sees the data as loaded.
// Reads as the owner, across both demo companies (see test/owner.ts).
const read = <R extends Record<string, unknown>>(sql: string, values?: unknown[]) =>
  ownerRows<R>(sql, values);

const HARBOR = "demo-harbor-supply";
const CEDAR = "demo-cedar-grocers";

describe("the totals per company match the flat spreadsheet", () => {
  // Worked out by hand from staging.flat_sales (the sums are in NOTES.md), so
  // this doesn't trust the same SQL that did the copying.
  const EXPECTED = [
    { org_id: CEDAR, sales: 9, lines: 11, units: 30, revenue: "134.45" },
    { org_id: HARBOR, sales: 9, lines: 13, units: 38, revenue: "460.25" },
  ];

  it("in the final tables", async () => {
    const rows = await read(`
      SELECT s.org_id,
             count(DISTINCT s.sale_id)::int            AS sales,
             count(*)::int                             AS lines,
             sum(l.quantity)::int                      AS units,
             sum(l.quantity * l.unit_price)::text      AS revenue
      FROM sales AS s
      JOIN sale_lines AS l USING (org_id, sale_id)
      GROUP BY s.org_id
      ORDER BY s.org_id`);
    expect(rows).toEqual(EXPECTED);
  });

  it("in the 1NF step too, so no line was lost or doubled on the way", async () => {
    const rows = await read(`
      SELECT org_id,
             count(DISTINCT order_ref)::int        AS sales,
             count(*)::int                         AS lines,
             sum(quantity)::int                    AS units,
             sum(quantity * unit_price)::text      AS revenue
      FROM staging.sale_lines_1nf
      GROUP BY org_id
      ORDER BY org_id`);
    expect(rows).toEqual(EXPECTED);
  });

  it("for every single-value row of the flat table, line by line", async () => {
    // Rows 5 and 16 hold lists, and are checked by the totals above. Every other
    // flat row must reappear as exactly one sale line with the same numbers.
    const mismatches = await read(`
      SELECT f.row_no
      FROM staging.flat_sales AS f
      WHERE f.product_name !~ '[;,]'
        AND NOT EXISTS (
          SELECT 1
          FROM sales AS s
          JOIN sale_lines AS l USING (org_id, sale_id)
          JOIN products   AS p USING (org_id, product_id)
          WHERE s.org_id = f.org_id AND s.order_ref = f.order_ref AND s.sale_date = f.order_date
            AND p.name = f.product_name AND l.quantity = f.quantity::int AND l.unit_price = f.unit_price::numeric)`);
    expect(mismatches).toEqual([]);
  });
});

describe("the conflict rule: the latest sale wins", () => {
  it("keeps one email and one city per customer, from their latest sale", async () => {
    const rows = await read(
      `SELECT org_id, name, email, city FROM customers
       WHERE name IN ('Aisha Khan', 'Usman Tariq', 'Bilal Ahmed') ORDER BY org_id, name`,
    );
    expect(rows).toEqual([
      { org_id: CEDAR, name: "Aisha Khan", email: "aisha.khan@example.com", city: "Lahore" },
      { org_id: CEDAR, name: "Usman Tariq", email: "usman.tariq@example.com", city: "Lahore" },
      { org_id: HARBOR, name: "Aisha Khan", email: "aisha.khan@example.com", city: "Lahore" },
      { org_id: HARBOR, name: "Bilal Ahmed", email: "bilal.ahmed@example.com", city: "Karachi" },
    ]);
  });

  it("sets each list price from the latest sale, and keeps what was actually paid on each line", async () => {
    const prices = await read(
      `SELECT org_id, name, list_price FROM products WHERE name IN ('Stapler', 'Dish soap 500ml') ORDER BY org_id`,
    );
    expect(prices).toEqual([
      { org_id: CEDAR, name: "Dish soap 500ml", list_price: "2.25" },
      { org_id: HARBOR, name: "Stapler", list_price: "12.50" },
    ]);

    // Order HS-1007 (flat row 8) paid 13.75 for its stapler, and still says so.
    const paid = await read(`
      SELECT l.unit_price
      FROM sales AS s JOIN sale_lines AS l USING (org_id, sale_id) JOIN products AS p USING (org_id, product_id)
      WHERE s.org_id = '${HARBOR}' AND s.order_ref = 'HS-1007' AND p.name = 'Stapler'`);
    expect(paid).toEqual([{ unit_price: "13.75" }]);
  });

  it("keeps the same person at two companies as two separate customers", async () => {
    const rows = await read(`SELECT org_id FROM customers WHERE email = 'aisha.khan@example.com' ORDER BY org_id`);
    expect(rows).toEqual([{ org_id: CEDAR }, { org_id: HARBOR }]);
  });
});

// Tests that try to change data, each inside a transaction that is rolled back.
describe("with a transaction that is rolled back", () => {
  let client: Client;

  beforeEach(async () => {
    client = newClient(env.TEST_OWNER_DATABASE_URL, "a normalization test");
    await client.connect();
    await client.query("BEGIN");
  });

  afterEach(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  // Runs one statement and returns the Postgres error code it fails with, or
  // "ok". A failed statement spoils the transaction, so it runs inside a
  // savepoint that is rolled back afterwards.
  async function attempt(sql: string, values?: unknown[]): Promise<string> {
    await client.query("SAVEPOINT attempt");
    try {
      await client.query(sql, values);
      await client.query("RELEASE SAVEPOINT attempt");
      return "ok";
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT attempt");
      return (error as { code?: string }).code ?? "unknown";
    }
  }

  const one = async <R>(sql: string, values?: unknown[]) => (await client.query(sql, values)).rows[0] as R;

  describe("a foreign key across companies is refused", () => {
    // 23503 is Postgres's foreign_key_violation.
    it("a Harbor sale line can't point at a Cedar product", async () => {
      const sale = await one<{ sale_id: number }>("SELECT sale_id FROM sales WHERE org_id = $1 AND order_ref = 'HS-1001'", [HARBOR]);
      const cedarProduct = await one<{ product_id: number }>(
        "SELECT product_id FROM products WHERE org_id = $1 AND name = 'Green tea (100 bags)'",
        [CEDAR],
      );
      // The same product ID with Harbor's org_id: that (org_id, product_id) pair doesn't exist.
      expect(
        await attempt("INSERT INTO sale_lines (org_id, sale_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 99, $3, 1, 5.60)", [
          HARBOR,
          sale.sale_id,
          cedarProduct.product_id,
        ]),
      ).toBe("23503");
    });

    it("a Harbor sale can't belong to a Cedar customer", async () => {
      const cedarCustomer = await one<{ customer_id: number }>(
        "SELECT customer_id FROM customers WHERE org_id = $1 AND name = 'Hina Raza'",
        [CEDAR],
      );
      expect(
        await attempt("INSERT INTO sales (org_id, order_ref, sale_date, customer_id) VALUES ($1, 'HS-9999', '2026-12-01', $2)", [
          HARBOR,
          cedarCustomer.customer_id,
        ]),
      ).toBe("23503");
    });

    it("a Harbor product can't be in a Cedar category", async () => {
      const cedarCategory = await one<{ category_id: number }>(
        "SELECT category_id FROM categories WHERE org_id = $1 AND name = 'Beverages'",
        [CEDAR],
      );
      expect(
        await attempt("INSERT INTO products (org_id, name, category_id, list_price) VALUES ($1, 'Kettle', $2, 30.00)", [
          HARBOR,
          cedarCategory.category_id,
        ]),
      ).toBe("23503");
    });

    it("no business row can name a company that doesn't exist", async () => {
      expect(await attempt("INSERT INTO customers (org_id, name, email, city) VALUES ('no-such-company', 'X', 'x@example.com', 'Lahore')")).toBe(
        "23503",
      );
    });
  });

  describe("the anomalies from prompt 4 can no longer happen", () => {
    it("several values in one cell: a list is refused where one number belongs", async () => {
      const sale = await one<{ sale_id: number }>("SELECT sale_id FROM sales WHERE org_id = $1 AND order_ref = 'HS-1004'", [HARBOR]);
      const product = await one<{ product_id: number }>("SELECT product_id FROM products WHERE org_id = $1 AND name = 'Stapler'", [HARBOR]);
      // 22P02 is invalid_text_representation: '1; 2' is not an integer.
      expect(
        await attempt(
          `INSERT INTO sale_lines (org_id, sale_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 99, $3, '1; 2', 12.50)`,
          [HARBOR, sale.sale_id, product.product_id],
        ),
      ).toBe("22P02");
    });

    it("update anomaly: an email is stored once, so one update changes it everywhere", async () => {
      // Structurally: among the business tables, only customers has an email or a city column.
      const columns = await client.query<{ table_name: string; column_name: string }>(`
        SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name IN ('email', 'city') ORDER BY table_name, column_name`);
      expect(columns.rows).toEqual([
        { table_name: "customers", column_name: "city" },
        { table_name: "customers", column_name: "email" },
      ]);

      await client.query("UPDATE customers SET email = 'aisha.k@example.com' WHERE org_id = $1 AND name = 'Aisha Khan'", [HARBOR]);
      const emails = await client.query<{ email: string }>(
        `SELECT DISTINCT c.email FROM sales AS s JOIN customers AS c USING (org_id, customer_id)
         WHERE s.org_id = $1 AND c.name = 'Aisha Khan'`,
        [HARBOR],
      );
      // Every one of her Harbor sales (HS-1001, HS-1003, HS-1008) now shows the new email.
      expect(emails.rows).toEqual([{ email: "aisha.k@example.com" }]);
      // And Cedar's Aisha is a different customer, untouched.
      expect(await one("SELECT email FROM customers WHERE org_id = $1 AND name = 'Aisha Khan'", [CEDAR])).toEqual({
        email: "aisha.khan@example.com",
      });
    });

    it("update anomaly: two customers can't share one email in a company", async () => {
      // 23505 is unique_violation.
      expect(
        await attempt("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Someone Else', 'bilal.ahmed@example.com', 'Lahore')", [HARBOR]),
      ).toBe("23505");
    });

    it("insert anomaly: a product can be added before anyone buys it", async () => {
      const household = await one<{ category_id: number }>(
        "SELECT category_id FROM categories WHERE org_id = $1 AND name = 'Household'",
        [CEDAR],
      );
      expect(
        await attempt("INSERT INTO products (org_id, name, category_id, list_price) VALUES ($1, 'Hand sanitizer 250ml', $2, 1.90)", [
          CEDAR,
          household.category_id,
        ]),
      ).toBe("ok");
      // And no sale had to be invented for it.
      expect(await one("SELECT count(*)::int AS n FROM sales WHERE org_id = $1", [CEDAR])).toEqual({ n: 9 });
    });

    it("insert anomaly: a customer can be added before their first order", async () => {
      expect(
        await attempt("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'New Customer', 'new.customer@example.com', 'Sialkot')", [CEDAR]),
      ).toBe("ok");
    });

    it("delete anomaly: deleting Omar Farooq's only sale keeps Omar and the Desk organizer", async () => {
      await client.query("DELETE FROM sales WHERE org_id = $1 AND order_ref = 'HS-1006'", [HARBOR]);
      expect(await one("SELECT name, email, city FROM customers WHERE org_id = $1 AND name = 'Omar Farooq'", [HARBOR])).toEqual({
        name: "Omar Farooq",
        email: "omar.farooq@example.com",
        city: "Multan",
      });
      expect(await one("SELECT list_price FROM products WHERE org_id = $1 AND name = 'Desk organizer'", [HARBOR])).toEqual({
        list_price: "18.00",
      });
      // The sale's own line went with it (ON DELETE CASCADE): no line is left pointing at nothing.
      expect(
        await one(
          `SELECT count(*)::int AS n FROM sale_lines AS l JOIN products AS p USING (org_id, product_id)
           WHERE l.org_id = $1 AND p.name = 'Desk organizer'`,
          [HARBOR],
        ),
      ).toEqual({ n: 0 });
    });

    it("delete anomaly: deleting Fatima Noor's only sale keeps the Beverages category", async () => {
      await client.query("DELETE FROM sales WHERE org_id = $1 AND order_ref = 'CL-506'", [CEDAR]);
      const categories = await client.query<{ name: string }>("SELECT name FROM categories WHERE org_id = $1 ORDER BY name", [CEDAR]);
      expect(categories.rows.map((r) => r.name)).toEqual(["Beverages", "Household", "Oils", "Rice and grains"]);
    });

    it("a customer or product that still has sales can't be deleted by mistake", async () => {
      expect(await attempt("DELETE FROM customers WHERE org_id = $1 AND name = 'Hina Raza'", [CEDAR])).toBe("23503");
      expect(await attempt("DELETE FROM products WHERE org_id = $1 AND name = 'Stapler'", [HARBOR])).toBe("23503");
    });
  });
});
