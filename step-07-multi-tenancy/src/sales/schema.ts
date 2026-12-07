import { z } from "zod";

// The input and output shapes of the three read-only tools. One Zod schema
// gives the TypeScript type, the check the SDK runs before a tool does (a
// failure goes back to the model as a tool error with these messages), and the
// JSON Schema the model sees in tools/list.
//
// Inputs are strict objects: an argument a tool doesn't know (such as an
// org_id, or a piece of SQL) is refused with an error, not silently ignored.
// The company always comes from the verified token, so no tool has a company
// argument. And no input is ever SQL: the model picks a name from an enum, and
// the server runs the fixed query behind that name.
//
// Money and dates are plain text in every output ("460.25", "2026-03-01"), so
// no float rounding or timezone can change them on the way to the model.

// ---- Shared pieces ------------------------------------------------------------

const DATE_HINT = "written as YYYY-MM-DD, such as 2026-03-01";

// A calendar date as YYYY-MM-DD text. Checked as a real date (no 2026-02-30),
// then kept as text: it goes to Postgres as text and is cast there to a date,
// so JavaScript's Date (and its timezone) is never involved.
function isoDate(name: string) {
  return z
    .string({ error: `${name} must be a date ${DATE_HINT}.` })
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${name} must be a date ${DATE_HINT}.`)
    .refine(isRealDate, `${name} is not a real calendar date. Use a date ${DATE_HINT}.`);
}

function isRealDate(text: string): boolean {
  const [year, month, day] = text.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// The longest range one call may cover, so a query stays small.
const MAX_RANGE_DAYS = 3_660;
const daysBetween = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

// The two checks every from/to pair gets: in order, and not too long.
type Range = { from?: string | undefined; to?: string | undefined };
function checkRange<T extends z.ZodType<Range>>(schema: T) {
  return schema
    .refine((input) => input.from === undefined || input.to === undefined || input.from <= input.to, {
      message: "from must be on or before to. Swap them, or leave one out.",
      path: ["from"],
    })
    .refine((input) => input.from === undefined || input.to === undefined || daysBetween(input.from, input.to) <= MAX_RANGE_DAYS, {
      message: `The range can be at most ${MAX_RANGE_DAYS} days (about 10 years). Ask for a shorter range, or leave from and to out for all time.`,
      path: ["to"],
    });
}

// Refuses an argument the tool doesn't have, and names the ones it does.
const onlyThese = (tool: string, accepted: string) => ({
  error: (issue: { code: string; keys?: string[] }) =>
    issue.code === "unrecognized_keys" ? `Unknown argument(s): ${(issue.keys ?? []).join(", ")}. ${tool} takes only ${accepted}.` : undefined,
});

// ---- describe_schema ----------------------------------------------------------

// The tables describe_schema can describe: the six normalized tables and the
// flat spreadsheet they came from. The 1NF and 2NF tables in the staging
// schema are steps of the walkthrough in NOTES.md, not tables anyone queries,
// so they are left out to keep the answer small.
export const TABLE_NAMES = ["companies", "customers", "categories", "products", "sales", "sale_lines", "staging.flat_sales"] as const;
export type TableName = (typeof TABLE_NAMES)[number];

export const describeSchemaInput = z.strictObject(
  {
    table: z
      .enum(TABLE_NAMES, { error: `table must be one of: ${TABLE_NAMES.join(", ")}. Leave it out to describe them all.` })
      .optional()
      .describe("Describe only this table. Leave it out to describe every table."),
  },
  onlyThese("describe_schema", "table"),
);
export type DescribeSchemaInput = z.infer<typeof describeSchemaInput>;

export const describeSchemaOutput = z.object({
  tables: z.array(
    z.object({
      name: z.string().describe("The table's name. staging.flat_sales is the old spreadsheet; the others are the normalized design."),
      purpose: z.string().nullable().describe("What one row of the table means."),
      rows_for_your_company: z.number().int().describe("How many rows of this table belong to the signed-in user's company."),
      primary_key: z.string().nullable().describe("The columns that identify one row."),
      foreign_keys: z.array(z.string()).describe("The links to other tables. Each includes org_id, so a row can only point at its own company's rows."),
      unique: z.array(z.string()).describe("Columns whose values can't repeat within a company."),
      columns: z.array(
        z.object({
          name: z.string(),
          type: z.string().describe("The Postgres type, such as integer, text, date or numeric(10,2)."),
          required: z.boolean().describe("true if the column can never be empty (NOT NULL)."),
          note: z.string().nullable().describe("Why the column is there, when that isn't obvious."),
        }),
      ),
    }),
  ),
});

// ---- answer_business_question -------------------------------------------------

// The ten questions answer_business_question can answer. Each name has one
// fixed, reviewed query behind it, in questions.ts.
export const QUESTIONS = {
  monthly_revenue: "Revenue, orders and units for each month that had sales, oldest first.",
  revenue_summary: "Total orders, units and revenue, with the first and last sale date.",
  top_products: "Best-selling products by revenue, with units and orders.",
  best_customers: "Customers who bought, biggest spenders first, with their orders and total spent.",
  revenue_by_category: "Revenue, units and orders for each product category.",
  revenue_by_city: "Revenue by the customer's current city, with how many customers live there.",
  average_order_value: "The average, smallest and largest order value.",
  repeat_customers: "Customers with two or more orders, with their first and last order dates.",
  largest_orders: "The biggest orders by value, with their date, customer and number of lines.",
  price_changes: "Order lines where the price paid differs from the product's list price today.",
} as const;
export type QuestionName = keyof typeof QUESTIONS;
const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

const LIMIT_ROWS = "limit must be a whole number from 1 to 50.";

export const answerBusinessQuestionInput = checkRange(
  z.strictObject(
    {
      question: z
        .enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}.` })
        .describe(`Which question to answer:\n${QUESTION_NAMES.map((name) => `- ${name}: ${QUESTIONS[name]}`).join("\n")}`),
      from: isoDate("from").optional().describe(`Only count sales on or after this day, ${DATE_HINT}. Leave out for no start limit.`),
      to: isoDate("to").optional().describe(`Only count sales on or before this day, ${DATE_HINT}. Leave out for no end limit.`),
      limit: z
        .number({ error: LIMIT_ROWS })
        .int(LIMIT_ROWS)
        .min(1, LIMIT_ROWS)
        .max(50, LIMIT_ROWS)
        .default(10)
        .describe("The most rows to return, 1 to 50. Defaults to 10. Questions with a one-row answer ignore it."),
    },
    onlyThese("answer_business_question", "question, from, to and limit"),
  ),
);
export type AnswerBusinessQuestionInput = z.infer<typeof answerBusinessQuestionInput>;

// Every question answers with a small table: named columns and rows. One shape
// for all ten keeps the output schema simple for every client.
const COLUMN_KINDS = ["text", "integer", "money", "date", "month"] as const;
export type ColumnKind = (typeof COLUMN_KINDS)[number];

const cell = z.union([z.string(), z.number(), z.null()]);
const table = z.object({
  columns: z.array(
    z.object({
      name: z.string(),
      kind: z
        .enum(COLUMN_KINDS)
        .describe("money: exact text with two decimals in the company's own currency; date: YYYY-MM-DD text; month: YYYY-MM text."),
      description: z.string(),
    }),
  ),
  rows: z.array(z.record(z.string(), cell)).describe("One object per row, keyed by column name."),
});
export type Table = z.infer<typeof table>;

export const answerBusinessQuestionOutput = table.extend({
  question: z.string(),
  title: z.string().describe("The question in plain words."),
  from: z.string().nullable().describe("The start of the range counted (YYYY-MM-DD), or null for no start limit."),
  to: z.string().nullable().describe("The end of the range counted (YYYY-MM-DD), or null for no end limit."),
  truncated: z.boolean().describe("true if more rows exist than limit allowed. Ask again with a bigger limit or a shorter range."),
});

// ---- list_orders --------------------------------------------------------------

const ORDER_LIMIT = "limit must be a whole number from 1 to 50.";
const CURSOR_HINT = "cursor must be the nextCursor text from a previous list_orders call. Leave it out to start from the newest order.";

// A search text for a filter: trimmed, 1 to 100 characters. It is matched as
// plain text (its % and _ are escaped in orders.ts), never as a pattern or SQL.
function searchText(name: string, what: string) {
  const message = `${name} must be 1 to 100 characters of ${what}.`;
  return z.string({ error: message }).trim().min(1, message).max(100, message);
}

export const listOrdersInput = checkRange(
  z.strictObject(
    {
      from: isoDate("from").optional().describe(`Only orders on or after this day, ${DATE_HINT}. Leave out for no start limit.`),
      to: isoDate("to").optional().describe(`Only orders on or before this day, ${DATE_HINT}. Leave out for no end limit.`),
      customer: searchText("customer", "a customer's name or email")
        .optional()
        .describe("Only orders from customers whose name or email contains this text, ignoring case, such as \"aisha\" or \"@example.com\"."),
      product: searchText("product", "a product name")
        .optional()
        .describe("Only orders with at least one line for a product whose name contains this text, ignoring case, such as \"stapler\"."),
      limit: z
        .number({ error: ORDER_LIMIT })
        .int(ORDER_LIMIT)
        .min(1, ORDER_LIMIT)
        .max(50, ORDER_LIMIT)
        .default(20)
        .describe("How many orders to return in this page, 1 to 50. Defaults to 20."),
      // Checked for shape here; orders.ts decodes it and checks what is inside.
      cursor: z
        .string({ error: CURSOR_HINT })
        // Up to 400 characters: a cursor now carries the company and user IDs.
        .regex(/^[A-Za-z0-9_-]{1,400}$/, CURSOR_HINT)
        .optional()
        .describe("The nextCursor value from the previous list_orders call, to get the next page. Send the same filters again with it. Leave out for the first page."),
    },
    onlyThese("list_orders", "from, to, customer, product, limit and cursor"),
  ),
);
export type ListOrdersInput = z.infer<typeof listOrdersInput>;

const orderRow = z.object({
  order_ref: z.string().describe("The order number."),
  sale_date: z.string().describe("The day of the order, YYYY-MM-DD."),
  customer: z.string().describe("Who placed it."),
  lines: z.number().int().describe("Lines on the order."),
  units: z.number().int().describe("Units on the order."),
  total: z.string().describe("The order's value: exact text with two decimals, in the company's own currency."),
});
export type OrderRow = z.infer<typeof orderRow>;

export const listOrdersOutput = z.object({
  orders: z.array(orderRow).describe("This page of orders, newest first."),
  matching: z
    .object({
      orders: z.number().int().describe("How many orders match the filters in all, across every page."),
      revenue: z.string().describe("Their combined value, exact text with two decimals."),
    })
    .describe("The whole result, so you can answer \"how many\" or \"how much\" without reading every page."),
  nextCursor: z.string().nullable().describe("Pass this as cursor, with the same filters, to get the next page. null on the last page."),
});
export type ListOrdersOutput = z.infer<typeof listOrdersOutput>;

// ---- get_sales_summary --------------------------------------------------------

// Each grouping is answered by one of answer_business_question's reviewed
// queries (questions.ts), so the numbers always agree between the two tools.
export const SUMMARY_GROUPS = {
  month: "Revenue, orders and units for each month that had sales, oldest first.",
  product: "Revenue, units and orders for each product, best seller first.",
  customer: "Orders and total spent for each customer, biggest spender first.",
} as const;
export type SummaryGroup = keyof typeof SUMMARY_GROUPS;
const SUMMARY_GROUP_NAMES = Object.keys(SUMMARY_GROUPS) as [SummaryGroup, ...SummaryGroup[]];

export const getSalesSummaryInput = checkRange(
  z.strictObject(
    {
      group_by: z
        .enum(SUMMARY_GROUP_NAMES, { error: `group_by must be one of: ${SUMMARY_GROUP_NAMES.join(", ")}.` })
        .describe(`How to break the totals down:\n${SUMMARY_GROUP_NAMES.map((name) => `- ${name}: ${SUMMARY_GROUPS[name]}`).join("\n")}`),
      from: isoDate("from").optional().describe(`Only count sales on or after this day, ${DATE_HINT}. Leave out for no start limit.`),
      to: isoDate("to").optional().describe(`Only count sales on or before this day, ${DATE_HINT}. Leave out for no end limit.`),
      limit: z
        .number({ error: LIMIT_ROWS })
        .int(LIMIT_ROWS)
        .min(1, LIMIT_ROWS)
        .max(50, LIMIT_ROWS)
        .default(12)
        .describe("The most groups to return, 1 to 50. Defaults to 12."),
    },
    onlyThese("get_sales_summary", "group_by, from, to and limit"),
  ),
);
export type GetSalesSummaryInput = z.infer<typeof getSalesSummaryInput>;

export const getSalesSummaryOutput = table.extend({
  group_by: z.string(),
  title: z.string().describe("What the rows are, in plain words."),
  from: z.string().nullable().describe("The start of the range counted (YYYY-MM-DD), or null for no start limit."),
  to: z.string().nullable().describe("The end of the range counted (YYYY-MM-DD), or null for no end limit."),
  totals: z
    .object({
      orders: z.number().int(),
      units: z.number().int(),
      revenue: z.string().describe("Exact text with two decimals."),
    })
    .describe("The whole range's totals, including any groups cut off by limit."),
  truncated: z.boolean().describe("true if more groups exist than limit allowed. The totals still count them."),
});

// ---- create_order -------------------------------------------------------------

// Today in UTC as YYYY-MM-DD. An order can't be dated in the future.
export const todayUtc = () => new Date().toISOString().slice(0, 10);

const ORDER_REF = "order_ref must be 1 to 40 letters, digits or hyphens, such as HS-2001.";
const QUANTITY = "quantity must be a whole number from 1 to 10000.";
const LINES = "lines must list 1 to 50 products, each with a quantity.";

export const createOrderInput = z.strictObject(
  {
    order_ref: z
      .string({ error: ORDER_REF })
      .trim()
      .regex(/^[A-Za-z0-9-]{1,40}$/, ORDER_REF)
      .describe(
        "The order number for the receipt, unique within the company, such as HS-2001. It is also what stops an order being created twice: if a call is repeated with the same order_ref, the second is refused and the first order stands.",
      ),
    sale_date: isoDate("sale_date")
      .refine((date) => date >= "2000-01-01", "sale_date must be 2000-01-01 or later.")
      .refine((date) => date <= todayUtc(), "sale_date can't be in the future. Leave it out for today.")
      .optional()
      .describe(`The day of the order, ${DATE_HINT}. Leave out for today (UTC). Never in the future.`),
    customer_email: z
      .string({ error: "customer_email must be the email of one of the company's existing customers." })
      .trim()
      .toLowerCase()
      .min(3, "customer_email must be the email of one of the company's existing customers.")
      .max(254, "customer_email is too long to be an email address.")
      .describe("The email of the customer placing the order. They must already be one of the company's customers: this tool doesn't create customers."),
    lines: z
      .array(
        z.strictObject(
          {
            product: z
              .string({ error: "product must be the exact name of a product in the company's catalog." })
              .trim()
              .min(1, "product must be the exact name of a product in the company's catalog.")
              .max(100, "product must be at most 100 characters.")
              .describe("The product's exact name in the catalog, such as \"Stapler\"."),
            quantity: z
              .number({ error: QUANTITY })
              .int(QUANTITY)
              .min(1, QUANTITY)
              .max(10_000, QUANTITY)
              .describe("How many units, 1 to 10000."),
          },
          onlyThese("each line", "product and quantity"),
        ),
        { error: LINES },
      )
      .min(1, LINES)
      .max(50, LINES)
      .refine((lines) => new Set(lines.map((l) => l.product)).size === lines.length, {
        message: "Each product may appear on only one line. Add the quantities together instead.",
      })
      .describe("The products ordered, one line each, in the order they should appear. The price is always the product's current list price: it can't be set here."),
  },
  onlyThese("create_order", "order_ref, sale_date, customer_email and lines"),
);
export type CreateOrderInput = z.infer<typeof createOrderInput>;

export const createOrderOutput = z.object({
  order_ref: z.string(),
  sale_date: z.string().describe("YYYY-MM-DD."),
  customer: z.string().describe("The customer's name."),
  lines: z.array(
    z.object({
      line_no: z.number().int(),
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.string().describe("The product's list price when the order was created, now kept on the line. Exact text."),
      line_total: z.string().describe("quantity × unit_price, exact text."),
    }),
  ),
  total: z.string().describe("The order's value, exact text with two decimals."),
});
export type CreateOrderOutput = z.infer<typeof createOrderOutput>;

// ---- compare_designs ----------------------------------------------------------

export const COMPARISONS = {
  total_revenue: "Total revenue, added up from the flat spreadsheet and from the normalized tables.",
  customer_count: "How many customers the company has, counted in each design.",
  customer_details: "Customers whose email or city disagrees between rows of the flat spreadsheet.",
  product_prices: "Products sold at more than one price, and how each design keeps those prices.",
} as const;
export type ComparisonName = keyof typeof COMPARISONS;
const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export const compareDesignsInput = z.strictObject(
  {
    question: z
      .enum(COMPARISON_NAMES, { error: `question must be one of: ${COMPARISON_NAMES.join(", ")}.` })
      .describe(`Which question to run against both designs:\n${COMPARISON_NAMES.map((name) => `- ${name}: ${COMPARISONS[name]}`).join("\n")}`),
  },
  onlyThese("compare_designs", "question"),
);
export type CompareDesignsInput = z.infer<typeof compareDesignsInput>;

export const compareDesignsOutput = z.object({
  question: z.string(),
  title: z.string(),
  flat: table.describe("The answer from staging.flat_sales, the old spreadsheet."),
  normalized: table.describe("The answer from the normalized tables."),
  differences: z.array(z.string()).describe("Each way the two answers differ, in plain words. Empty if they agree."),
  anomaly: z.string().describe("The design problem in the flat spreadsheet that this question shows."),
  explanation: z.string().describe("How the normalized design avoids it."),
});
export type CompareDesignsOutput = z.infer<typeof compareDesignsOutput>;
