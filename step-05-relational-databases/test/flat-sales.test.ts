import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { neonDatabase } from "../src/db";

// Migration 0001 loads a flat spreadsheet export with problems planted on
// purpose, and NOTES.md points at them by row number. These tests run the same
// queries on this run's freshly migrated database, so if the data and the
// notes ever drift apart, a test fails.
const database = neonDatabase(env.DATABASE_URL);
const rowsOf = <R extends Record<string, unknown>>(sql: string) => database.readOnly((query) => query<R>(sql));

describe("staging.flat_sales after migration 0001", () => {
  it("holds 21 rows for two companies", async () => {
    expect(
      await rowsOf("SELECT org_id, count(*)::int AS lines FROM staging.flat_sales GROUP BY org_id ORDER BY org_id"),
    ).toEqual([
      { org_id: "demo-cedar-grocers", lines: 10 },
      { org_id: "demo-harbor-supply", lines: 11 },
    ]);
  });

  it("has cells holding several values (rows 5 and 16)", async () => {
    const rows = await rowsOf<{ row_no: number }>(
      "SELECT row_no FROM staging.flat_sales WHERE product_name ~ '[;,]' ORDER BY row_no",
    );
    expect(rows.map((r) => r.row_no)).toEqual([5, 16]);
  });

  it("has customers with two different emails, and one with two cities", async () => {
    const emails = await rowsOf(`
      SELECT org_id, customer_name, array_agg(DISTINCT customer_email ORDER BY customer_email) AS emails
      FROM staging.flat_sales
      GROUP BY org_id, customer_name
      HAVING count(DISTINCT customer_email) > 1
      ORDER BY org_id, customer_name`);
    expect(emails).toEqual([
      { org_id: "demo-cedar-grocers", customer_name: "Usman Tariq", emails: ["usman.t@example.com", "usman.tariq@example.com"] },
      { org_id: "demo-harbor-supply", customer_name: "Aisha Khan", emails: ["a.khan@example.com", "aisha.khan@example.com"] },
    ]);

    const cities = await rowsOf(`
      SELECT org_id, customer_name, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
      FROM staging.flat_sales
      GROUP BY org_id, customer_name
      HAVING count(DISTINCT customer_city) > 1`);
    expect(cities).toEqual([{ org_id: "demo-harbor-supply", customer_name: "Bilal Ahmed", cities: ["Karachi", "Lahore"] }]);
  });

  it("has products sold at two different prices (Stapler and Dish soap 500ml)", async () => {
    const rows = await rowsOf(`
      SELECT org_id, product_name, array_agg(DISTINCT unit_price ORDER BY unit_price) AS prices
      FROM staging.flat_sales
      WHERE product_name !~ '[;,]'
      GROUP BY org_id, product_name
      HAVING count(DISTINCT unit_price) > 1
      ORDER BY org_id, product_name`);
    expect(rows).toEqual([
      { org_id: "demo-cedar-grocers", product_name: "Dish soap 500ml", prices: ["2.25", "2.40"] },
      { org_id: "demo-harbor-supply", product_name: "Stapler", prices: ["12.50", "13.75"] },
    ]);
  });

  it("has four customers who appear in one row only", async () => {
    const rows = await rowsOf<{ value: string; row_no: number }>(`
      SELECT customer_name AS value, min(row_no) AS row_no
      FROM staging.flat_sales
      GROUP BY org_id, customer_name
      HAVING count(*) = 1
      ORDER BY row_no`);
    expect(rows).toEqual([
      { value: "Omar Farooq", row_no: 7 },
      { value: "Zainab Ali", row_no: 16 },
      { value: "Fatima Noor", row_no: 18 },
      { value: "Aisha Khan", row_no: 20 },
    ]);
  });

  it("has a product and a category whose only sale is rows 7 and 18", async () => {
    // Multi-value rows are left out: their cells hold lists, not one product.
    const onlyRow = (column: string) =>
      rowsOf<{ value: string; row_no: number }>(`
        SELECT ${column} AS value, min(row_no) AS row_no
        FROM staging.flat_sales
        WHERE product_name !~ '[;,]'
        GROUP BY org_id, ${column}
        HAVING count(*) = 1
        ORDER BY row_no`);
    expect(await onlyRow("product_name")).toEqual([
      { value: "Desk organizer", row_no: 7 },
      { value: "Green tea (100 bags)", row_no: 18 },
    ]);
    expect(await onlyRow("category")).toEqual([{ value: "Beverages", row_no: 18 }]);
  });
});
