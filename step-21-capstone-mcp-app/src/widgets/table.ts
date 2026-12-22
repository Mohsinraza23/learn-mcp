import { z } from "zod";

// The table shape the widget library draws (widgets/library: DataTable,
// BarChart, Report): named columns and rows. Moved here from step 20's
// src/sales/results.ts, without the sales results, so the inventory tools'
// results (instruction 4) and the widgets share one shape. The widgets import
// only this file and the result schemas, never a tool's input schema.
//
// Money and dates are plain text, as everywhere: "460.25", "2026-03-01".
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
