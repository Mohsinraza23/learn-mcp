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

export const answerBusinessQuestionInput = z
  .strictObject(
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
  )
  .refine((input) => input.from === undefined || input.to === undefined || input.from <= input.to, {
    message: "from must be on or before to. Swap them, or leave one out.",
    path: ["from"],
  })
  .refine((input) => input.from === undefined || input.to === undefined || daysBetween(input.from, input.to) <= MAX_RANGE_DAYS, {
    message: `The range can be at most ${MAX_RANGE_DAYS} days (about 10 years). Ask for a shorter range, or leave from and to out for all time.`,
    path: ["to"],
  });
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
