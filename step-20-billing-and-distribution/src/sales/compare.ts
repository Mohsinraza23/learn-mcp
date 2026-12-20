import type { ReadQuery } from "../db";
import type { ColumnKind, CompareDesignsOutput, ComparisonName } from "./schema";

// The fixed SQL behind compare_designs. Each comparison asks one question
// twice: once of staging.flat_sales (the old spreadsheet, one row per order
// line with everything repeated) and once of the normalized tables, both with
// WHERE org_id = $1 from the verified token. Then it says, in plain words,
// where the answers differ and which design problem caused it.
//
// The flat queries are written the way someone would naturally query a
// spreadsheet. That's the point: they show what goes wrong when you do.

type Column = { name: string; kind: ColumnKind; description: string };
type Row = Record<string, string | number | null>;
const col = (name: string, kind: ColumnKind, description: string): Column => ({ name, kind, description });

// Exact cents from a money text such as "460.25", for working out a gap.
const cents = (money: string) => Math.round(Number(money) * 100);
const money = (amount: number) => `${amount < 0 ? "-" : ""}${Math.floor(Math.abs(amount) / 100)}.${String(Math.abs(amount) % 100).padStart(2, "0")}`;

// A cell is a plain number when it matches this, and holds several values
// ("1; 2; 4") when it doesn't.
const ONE_NUMBER = `'^[0-9]+([.][0-9]+)?$'`;

async function totalRevenue(query: ReadQuery, orgId: string): Promise<CompareDesignsOutput> {
  // A plain SUM over the spreadsheet. Cells holding several values can't be
  // turned into numbers, so they are skipped rather than crashing the query.
  const [flat] = await query<{ rows: number; readable_rows: number; revenue: string; unreadable_orders: string }>(
    `WITH f AS (
       SELECT row_no, order_ref, quantity, unit_price,
              (quantity ~ ${ONE_NUMBER} AND unit_price ~ ${ONE_NUMBER}) AS readable
       FROM staging.flat_sales
       WHERE org_id = $1
     )
     SELECT count(*)::int                                   AS rows,
            count(*) FILTER (WHERE readable)::int           AS readable_rows,
            coalesce(sum(CASE WHEN readable THEN quantity::numeric * unit_price::numeric END), 0)::numeric(14,2)::text AS revenue,
            coalesce(string_agg(order_ref, ', ' ORDER BY row_no) FILTER (WHERE NOT readable), '') AS unreadable_orders
     FROM f`,
    [orgId],
  );
  const [normalized] = await query<{ lines: number; revenue: string }>(
    `SELECT count(*)::int                                                 AS lines,
            coalesce(sum(quantity * unit_price), 0)::numeric(14,2)::text  AS revenue
     FROM sale_lines
     WHERE org_id = $1`,
    [orgId],
  );
  const f = flat ?? { rows: 0, readable_rows: 0, revenue: "0.00", unreadable_orders: "" };
  const n = normalized ?? { lines: 0, revenue: "0.00" };

  const differences: string[] = [];
  const skipped = f.rows - f.readable_rows;
  if (f.revenue !== n.revenue) {
    differences.push(
      `The flat spreadsheet adds up to ${f.revenue}, but the normalized tables give ${n.revenue}: ${money(cents(n.revenue) - cents(f.revenue))} is missing.`,
    );
  }
  if (skipped > 0) {
    differences.push(
      `${skipped} spreadsheet row(s) (order ${f.unreadable_orders}) hold several products, prices or quantities in one cell, such as "1; 2; 4", so a plain SUM can't read them. The normalized tables store each of those as its own line.`,
    );
  }
  if (f.rows > 0 && f.rows !== n.lines) {
    differences.push(`The spreadsheet has ${f.rows} rows for ${n.lines} real order lines.`);
  }

  return {
    question: "total_revenue",
    title: "Total revenue",
    flat: {
      columns: [
        col("rows", "integer", "Spreadsheet rows for this company."),
        col("readable_rows", "integer", "Rows whose price and quantity are single numbers."),
        col("revenue", "money", "SUM(quantity × unit_price) over the readable rows."),
        col("unreadable_orders", "text", "Orders whose rows hold several values in one cell."),
      ],
      rows: [f],
    },
    normalized: {
      columns: [col("lines", "integer", "Order lines in sale_lines."), col("revenue", "money", "SUM(quantity × unit_price) over every line.")],
      rows: [n],
    },
    differences,
    anomaly: "Several values in one cell (the spreadsheet breaks first normal form).",
    explanation:
      "First normal form puts one value in each cell: every product on an order gets its own row in sale_lines, with a numeric quantity and price, so every line is counted.",
  };
}

async function customerCount(query: ReadQuery, orgId: string): Promise<CompareDesignsOutput> {
  const [flat] = await query<{ by_email: number; by_name: number }>(
    `SELECT count(DISTINCT customer_email)::int AS by_email,
            count(DISTINCT customer_name)::int  AS by_name
     FROM staging.flat_sales
     WHERE org_id = $1`,
    [orgId],
  );
  const [normalized] = await query<{ customers: number }>(`SELECT count(*)::int AS customers FROM customers WHERE org_id = $1`, [orgId]);
  const f = flat ?? { by_email: 0, by_name: 0 };
  const n = normalized ?? { customers: 0 };

  const differences: string[] = [];
  if (f.by_email !== n.customers) {
    differences.push(
      `Counting different emails in the spreadsheet gives ${f.by_email} customers, but the company has ${n.customers}: the same customer was typed with a different email on some rows.`,
    );
  }
  if (f.by_name === n.customers && f.by_email !== n.customers) {
    differences.push("Counting names happens to give the right number here, but two different people can share a name, so neither count can be trusted in the spreadsheet.");
  }

  return {
    question: "customer_count",
    title: "How many customers",
    flat: {
      columns: [
        col("by_email", "integer", "Different emails in the spreadsheet."),
        col("by_name", "integer", "Different names in the spreadsheet."),
      ],
      rows: [f],
    },
    normalized: { columns: [col("customers", "integer", "Rows in the customers table.")], rows: [n] },
    differences,
    anomaly: "Update anomaly: a customer's details are stored on every row, so a change reached only some rows.",
    explanation: "The normalized design stores each customer once, in customers, so there is exactly one row to count per customer.",
  };
}

async function customerDetails(query: ReadQuery, orgId: string): Promise<CompareDesignsOutput> {
  // Only the customers whose rows disagree, at most 20, so the answer stays small.
  const flat = await query<{ customer: string; emails: string; cities: string; rows: number }>(
    `SELECT customer_name                                                   AS customer,
            string_agg(DISTINCT customer_email, ', ' ORDER BY customer_email) AS emails,
            string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city)   AS cities,
            count(*)::int                                                   AS rows
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY customer_name
     HAVING count(DISTINCT customer_email) > 1 OR count(DISTINCT customer_city) > 1
     ORDER BY customer_name
     LIMIT 20`,
    [orgId],
  );
  // The same customers in the normalized table. The names travel as a
  // parameter (a value, never SQL).
  const normalized = await query<{ customer: string; email: string; city: string }>(
    `SELECT name AS customer, email, city
     FROM customers
     WHERE org_id = $1 AND name = ANY($2::text[])
     ORDER BY name`,
    [orgId, flat.map((row) => row.customer)],
  );

  const differences = flat.flatMap((row) => {
    const now = normalized.find((n) => n.customer === row.customer);
    const found: string[] = [];
    const emails = row.emails.split(", ");
    const cities = row.cities.split(", ");
    if (emails.length > 1) {
      found.push(`${row.customer}: ${emails.length} emails in the spreadsheet (${row.emails}). The customers table keeps one, ${now?.email ?? "none"}, from the latest sale.`);
    }
    if (cities.length > 1) {
      found.push(`${row.customer}: ${cities.length} cities in the spreadsheet (${row.cities}). The customers table keeps one, ${now?.city ?? "none"}, from the latest sale.`);
    }
    return found;
  });

  return {
    question: "customer_details",
    title: "Customers whose details disagree",
    flat: {
      columns: [
        col("customer", "text", "The customer's name."),
        col("emails", "text", "Every email typed for them."),
        col("cities", "text", "Every city typed for them."),
        col("rows", "integer", "Spreadsheet rows for them."),
      ],
      rows: flat as Row[],
    },
    normalized: {
      columns: [col("customer", "text", "The customer's name."), col("email", "text", "Their one email."), col("city", "text", "Their one city.")],
      rows: normalized as Row[],
    },
    differences,
    anomaly: "Update anomaly: the email and city are repeated on every row, and when they changed, only some rows were updated.",
    explanation:
      "The normalized design stores the email and city once, in customers. When the spreadsheet disagreed, the value from the customer's latest sale was kept (see NOTES.md), and a change now updates one row.",
  };
}

async function productPrices(query: ReadQuery, orgId: string): Promise<CompareDesignsOutput> {
  // Splits cells holding several values ("24.00; 12.50") into one item each,
  // then keeps only products seen at more than one price (at most 20).
  const flat = await query<{ product: string; prices: string; lines: number }>(
    `WITH items AS (
       SELECT item.product, item.price::numeric(10,2) AS price
       FROM staging.flat_sales AS f,
            unnest(regexp_split_to_array(f.product_name, ' *[;,] *'),
                   regexp_split_to_array(f.unit_price, ' *[;,] *')) AS item(product, price)
       WHERE f.org_id = $1 AND item.product IS NOT NULL AND item.price ~ ${ONE_NUMBER}
     ),
     by_price AS (
       SELECT product, price, count(*) AS n FROM items GROUP BY product, price
     )
     SELECT product,
            string_agg(price::text, ', ' ORDER BY price) AS prices,
            sum(n)::int                                  AS lines
     FROM by_price
     GROUP BY product
     HAVING count(*) > 1
     ORDER BY product
     LIMIT 20`,
    [orgId],
  );
  const normalized = await query<{ product: string; list_price: string; prices_paid: string }>(
    `SELECT p.name                               AS product,
            p.list_price::numeric(14,2)::text    AS list_price,
            (SELECT string_agg(x.price::text, ', ' ORDER BY x.price)
             FROM (SELECT DISTINCT l.unit_price AS price
                   FROM sale_lines AS l
                   WHERE l.org_id = p.org_id AND l.product_id = p.product_id) AS x) AS prices_paid
     FROM products AS p
     WHERE p.org_id = $1 AND p.name = ANY($2::text[])
     ORDER BY p.name`,
    [orgId, flat.map((row) => row.product)],
  );

  const differences = flat.map((row) => {
    const now = normalized.find((n) => n.product === row.product);
    return `${row.product}: the spreadsheet shows ${row.prices.split(", ").length} prices (${row.prices}), with nothing saying which is today's. The products table keeps one list price, ${now?.list_price ?? "none"}, from the latest sale, and each sale line keeps the price actually paid (${now?.prices_paid ?? "none"}).`;
  });

  return {
    question: "product_prices",
    title: "Products sold at more than one price",
    flat: {
      columns: [
        col("product", "text", "The product's name."),
        col("prices", "text", "Every unit price typed for it."),
        col("lines", "integer", "Order lines with this product."),
      ],
      rows: flat as Row[],
    },
    normalized: {
      columns: [
        col("product", "text", "The product's name."),
        col("list_price", "money", "Today's list price, stored once in products."),
        col("prices_paid", "text", "Every price actually paid, kept on each sale line."),
      ],
      rows: normalized as Row[],
    },
    differences,
    anomaly: "Repeated product facts: the spreadsheet mixes the catalog price and the price paid in one column, so a price change looks like a contradiction.",
    explanation:
      "The normalized design separates them: products.list_price is the price today, stored once, and sale_lines.unit_price is a copy kept on purpose, so a past order still adds up when the catalog price changes.",
  };
}

const COMPARE: Record<ComparisonName, (query: ReadQuery, orgId: string) => Promise<CompareDesignsOutput>> = {
  total_revenue: totalRevenue,
  customer_count: customerCount,
  customer_details: customerDetails,
  product_prices: productPrices,
};

export function compareDesigns(query: ReadQuery, orgId: string, question: ComparisonName): Promise<CompareDesignsOutput> {
  return COMPARE[question](query, orgId);
}
