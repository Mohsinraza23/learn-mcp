import type { ReadQuery } from "../db";
import type { ColumnKind, QuestionName, Table } from "./schema";

// The fixed SQL behind answer_business_question: one reviewed query per named
// question. The model chooses a name; it never writes or changes SQL. Every
// query:
// - takes the same four parameters, sent separately from the SQL text:
//     $1 the company (org_id) from the verified token, never from the input
//     $2 from and $3 to, as YYYY-MM-DD text or NULL for "no limit"
//     $4 the most rows to return (one more than the limit, to spot a cut)
// - filters with org_id = $1, and joins on org_id too, so even a join can't
//   reach another company's rows;
// - returns money and dates as text formatted by Postgres: numeric(14,2)
//   becomes "460.25" and to_char(..., 'YYYY-MM-DD') becomes "2026-03-01", so
//   JavaScript never turns them into floats or timezone-shifted Dates.

type Column = { name: string; kind: ColumnKind; description: string };
interface Question {
  title: string;
  columns: Column[];
  sql: string;
  // For the text summary: how to say "no rows".
  empty: string;
}

// The sales a question counts: this company's, inside the optional range.
const SALES_IN_RANGE = `
  s.org_id = $1
  AND ($2::date IS NULL OR s.sale_date >= $2::date)
  AND ($3::date IS NULL OR s.sale_date <= $3::date)`;

// Every sale line joined to its sale, on both columns of the key.
const LINES = `
  FROM sales AS s
  JOIN sale_lines AS l ON l.org_id = s.org_id AND l.sale_id = s.sale_id`;

const REVENUE = "sum(l.quantity * l.unit_price)::numeric(14,2)::text";

const col = (name: string, kind: ColumnKind, description: string): Column => ({ name, kind, description });
const ORDERS = col("orders", "integer", "Number of orders.");
const UNITS = col("units", "integer", "Units sold.");
const REVENUE_COL = col("revenue", "money", "Quantity × price paid, summed.");

export const QUESTION_SQL: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Revenue by month",
    columns: [col("month", "month", "The month, as YYYY-MM."), ORDERS, UNITS, REVENUE_COL],
    empty: "No sales in this range, so no months to show.",
    sql: `
      SELECT to_char(date_trunc('month', s.sale_date), 'YYYY-MM') AS month,
             count(DISTINCT s.sale_id)::int                       AS orders,
             sum(l.quantity)::int                                 AS units,
             ${REVENUE}                                           AS revenue
      ${LINES}
      WHERE ${SALES_IN_RANGE}
      GROUP BY 1
      ORDER BY 1
      LIMIT $4`,
  },

  // An aggregate without GROUP BY always returns exactly one row, even with no
  // sales, so coalesce turns "nothing" into 0 and 0.00.
  revenue_summary: {
    title: "Revenue summary",
    columns: [
      ORDERS,
      UNITS,
      REVENUE_COL,
      col("first_sale", "date", "The first day with a sale, or null."),
      col("last_sale", "date", "The last day with a sale, or null."),
    ],
    empty: "",
    sql: `
      SELECT count(DISTINCT s.sale_id)::int                                AS orders,
             coalesce(sum(l.quantity), 0)::int                             AS units,
             coalesce(sum(l.quantity * l.unit_price), 0)::numeric(14,2)::text AS revenue,
             to_char(min(s.sale_date), 'YYYY-MM-DD')                       AS first_sale,
             to_char(max(s.sale_date), 'YYYY-MM-DD')                       AS last_sale
      ${LINES}
      WHERE ${SALES_IN_RANGE}
      LIMIT $4`,
  },

  top_products: {
    title: "Top products by revenue",
    columns: [
      col("rank", "integer", "1 for the best seller."),
      col("product", "text", "The product's name."),
      col("category", "text", "The product's category."),
      UNITS,
      col("orders", "integer", "Orders that included this product."),
      REVENUE_COL,
    ],
    empty: "No products were sold in this range.",
    // Ties go to more units, then to the name, so the order never changes
    // between two calls.
    sql: `
      SELECT row_number() OVER (ORDER BY sum(l.quantity * l.unit_price) DESC, sum(l.quantity) DESC, p.name)::int AS rank,
             p.name                          AS product,
             c.name                          AS category,
             sum(l.quantity)::int            AS units,
             count(DISTINCT l.sale_id)::int  AS orders,
             ${REVENUE}                      AS revenue
      ${LINES}
      JOIN products   AS p ON p.org_id = l.org_id AND p.product_id = l.product_id
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${SALES_IN_RANGE}
      GROUP BY p.org_id, p.product_id, p.name, c.name
      ORDER BY rank
      LIMIT $4`,
  },

  best_customers: {
    title: "Best customers by total spent",
    columns: [
      col("customer", "text", "The customer's name."),
      col("email", "text", "Their current email."),
      col("city", "text", "Their current city."),
      ORDERS,
      col("total_spent", "money", "Everything they paid in this range."),
    ],
    empty: "No customer bought anything in this range.",
    sql: `
      SELECT cu.name                          AS customer,
             cu.email,
             cu.city,
             count(DISTINCT s.sale_id)::int   AS orders,
             ${REVENUE}                       AS total_spent
      ${LINES}
      JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
      WHERE ${SALES_IN_RANGE}
      GROUP BY cu.org_id, cu.customer_id
      ORDER BY sum(l.quantity * l.unit_price) DESC, cu.name, cu.customer_id
      LIMIT $4`,
  },

  revenue_by_category: {
    title: "Revenue by product category",
    columns: [
      col("category", "text", "The category's name."),
      col("products", "integer", "Products in this category that sold."),
      ORDERS,
      UNITS,
      REVENUE_COL,
    ],
    empty: "No products were sold in this range.",
    sql: `
      SELECT c.name                            AS category,
             count(DISTINCT p.product_id)::int AS products,
             count(DISTINCT s.sale_id)::int    AS orders,
             sum(l.quantity)::int              AS units,
             ${REVENUE}                        AS revenue
      ${LINES}
      JOIN products   AS p ON p.org_id = l.org_id AND p.product_id = l.product_id
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${SALES_IN_RANGE}
      GROUP BY c.org_id, c.category_id, c.name
      ORDER BY sum(l.quantity * l.unit_price) DESC, c.name
      LIMIT $4`,
  },

  // By the city each customer lives in now (customers.city), not where they
  // lived at the time of each sale: the normalized design keeps one city per
  // customer.
  revenue_by_city: {
    title: "Revenue by customer city",
    columns: [
      col("city", "text", "The customers' current city."),
      col("customers", "integer", "Customers in this city who bought."),
      ORDERS,
      REVENUE_COL,
    ],
    empty: "No customer bought anything in this range.",
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT s.sale_id)::int      AS orders,
             ${REVENUE}                          AS revenue
      ${LINES}
      JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
      WHERE ${SALES_IN_RANGE}
      GROUP BY cu.city
      ORDER BY sum(l.quantity * l.unit_price) DESC, cu.city
      LIMIT $4`,
  },

  // One total per order first, then the average of those. round() works on
  // numeric, so 460.25 / 9 = 51.1388… becomes exactly 51.14.
  average_order_value: {
    title: "Average order value",
    columns: [
      ORDERS,
      REVENUE_COL,
      col("average_order_value", "money", "Revenue ÷ orders, rounded to the cent."),
      col("smallest_order", "money", "The smallest order's value."),
      col("largest_order", "money", "The largest order's value."),
    ],
    empty: "",
    sql: `
      WITH order_totals AS (
        SELECT s.sale_id, sum(l.quantity * l.unit_price) AS total
        ${LINES}
        WHERE ${SALES_IN_RANGE}
        GROUP BY s.sale_id
      )
      SELECT count(*)::int                                     AS orders,
             coalesce(sum(total), 0)::numeric(14,2)::text       AS revenue,
             coalesce(round(avg(total), 2), 0)::numeric(14,2)::text AS average_order_value,
             coalesce(min(total), 0)::numeric(14,2)::text       AS smallest_order,
             coalesce(max(total), 0)::numeric(14,2)::text       AS largest_order
      FROM order_totals
      LIMIT $4`,
  },

  repeat_customers: {
    title: "Repeat customers (two or more orders)",
    columns: [
      col("customer", "text", "The customer's name."),
      col("city", "text", "Their current city."),
      ORDERS,
      col("total_spent", "money", "Everything they paid in this range."),
      col("first_order", "date", "Their first order in this range."),
      col("last_order", "date", "Their latest order in this range."),
    ],
    empty: "No customer ordered more than once in this range.",
    sql: `
      SELECT cu.name                                  AS customer,
             cu.city,
             count(DISTINCT s.sale_id)::int           AS orders,
             ${REVENUE}                               AS total_spent,
             to_char(min(s.sale_date), 'YYYY-MM-DD')  AS first_order,
             to_char(max(s.sale_date), 'YYYY-MM-DD')  AS last_order
      ${LINES}
      JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
      WHERE ${SALES_IN_RANGE}
      GROUP BY cu.org_id, cu.customer_id
      HAVING count(DISTINCT s.sale_id) >= 2
      ORDER BY count(DISTINCT s.sale_id) DESC, sum(l.quantity * l.unit_price) DESC, cu.name
      LIMIT $4`,
  },

  largest_orders: {
    title: "Largest orders by value",
    columns: [
      col("order_ref", "text", "The order number."),
      col("sale_date", "date", "The day of the order."),
      col("customer", "text", "Who placed it."),
      col("lines", "integer", "Lines on the order."),
      UNITS,
      col("total", "money", "The order's value."),
    ],
    empty: "No orders in this range.",
    sql: `
      SELECT s.order_ref,
             to_char(s.sale_date, 'YYYY-MM-DD') AS sale_date,
             cu.name                            AS customer,
             count(*)::int                      AS lines,
             sum(l.quantity)::int               AS units,
             ${REVENUE}                         AS total
      ${LINES}
      JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
      WHERE ${SALES_IN_RANGE}
      GROUP BY s.org_id, s.sale_id, cu.name
      ORDER BY sum(l.quantity * l.unit_price) DESC, s.sale_date, s.order_ref
      LIMIT $4`,
  },

  // The price paid is a copy kept on purpose (see NOTES.md): it records what
  // the customer actually paid, so it can differ from today's list price.
  price_changes: {
    title: "Lines sold at a price other than today's list price",
    columns: [
      col("order_ref", "text", "The order number."),
      col("sale_date", "date", "The day of the order."),
      col("product", "text", "The product's name."),
      col("quantity", "integer", "Units on this line."),
      col("price_paid", "money", "The unit price on this sale."),
      col("list_price", "money", "The product's list price today."),
      col("difference", "money", "price_paid − list_price: positive if the customer paid more."),
    ],
    empty: "Every line in this range was sold at today's list price.",
    sql: `
      SELECT s.order_ref,
             to_char(s.sale_date, 'YYYY-MM-DD')                  AS sale_date,
             p.name                                              AS product,
             l.quantity,
             l.unit_price::numeric(14,2)::text                   AS price_paid,
             p.list_price::numeric(14,2)::text                   AS list_price,
             (l.unit_price - p.list_price)::numeric(14,2)::text  AS difference
      ${LINES}
      JOIN products AS p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE ${SALES_IN_RANGE}
        AND l.unit_price <> p.list_price
      ORDER BY s.sale_date, s.order_ref, l.line_no
      LIMIT $4`,
  },
};

export interface Answer extends Table {
  title: string;
  empty: string;
  truncated: boolean;
}

export async function answerQuestion(
  query: ReadQuery,
  orgId: string,
  question: QuestionName,
  options: { from: string | null; to: string | null; limit: number },
): Promise<Answer> {
  const { title, columns, sql, empty } = QUESTION_SQL[question];
  // Ask for one row more than the limit: if it comes back, the answer was cut.
  const rows = await query(sql, [orgId, options.from, options.to, options.limit + 1]);
  return { title, empty, columns, rows: rows.slice(0, options.limit), truncated: rows.length > options.limit };
}
