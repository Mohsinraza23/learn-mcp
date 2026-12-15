import { z } from "zod";

// The structured results of the tools that have a widget, and the table shape
// they share. They live apart from schema.ts so the widgets (widgets/) can
// import them to check each result, without bundling the tools' input schemas
// and their model-facing descriptions into every widget. schema.ts re-exports
// them, so the server imports everything from schema.ts as before.
//
// Money and dates are plain text, as everywhere: "460.25", "2026-03-01".

// Every question answers with a small table: named columns and rows. One shape
// for all ten keeps the output schema simple for every client.
export const COLUMN_KINDS = ["text", "integer", "money", "date", "month"] as const;
export type ColumnKind = (typeof COLUMN_KINDS)[number];

const cell = z.union([z.string(), z.number(), z.null()]);
export const table = z.object({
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

export const orderRow = z.object({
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
export type GetSalesSummaryOutput = z.infer<typeof getSalesSummaryOutput>;

// The most customers and products the order form lists. Enough for a small
// distributor's catalog, and it keeps the result well under the hosts' size
// limits. Past it, the form says so and the user can type in the chat instead.
export const FORM_OPTION_LIMIT = 200;

export const openOrderFormOutput = z.object({
  customers: z
    .array(z.object({ name: z.string(), email: z.string() }))
    .describe("The company's customers, by name. The form sends the chosen one's email to create_order."),
  products: z
    .array(z.object({ name: z.string(), list_price: z.string().describe("Today's list price, exact text with two decimals.") }))
    .describe("The company's products, by name. create_order takes the exact name."),
  more_customers: z.boolean().describe(`true if the company has more than ${FORM_OPTION_LIMIT} customers; only the first ${FORM_OPTION_LIMIT} by name are listed.`),
  more_products: z.boolean().describe(`true if the company has more than ${FORM_OPTION_LIMIT} products; only the first ${FORM_OPTION_LIMIT} by name are listed.`),
  today: z.string().describe("Today in UTC, YYYY-MM-DD: the latest day an order may have."),
});
export type OpenOrderFormOutput = z.infer<typeof openOrderFormOutput>;

// What a tool returns instead, in an app that shows no confirmation form
// (step 16, src/confirm.ts): nothing is done yet, and here is the question. The
// order form shows it with its own Confirm button.
export const confirmationNeeded = z.object({
  confirmation: z.object({ summary: z.string(), confirmation_token: z.string(), expires_in_seconds: z.number() }),
});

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
