import { z } from "zod";

// What get_report_status returns. Its own file, with no server imports, so the
// TaskStatus widget checks its data against the same schema the tool declares.
export const REPORT_STATUSES = ["queued", "running", "awaiting_approval", "published", "refused", "expired", "failed"] as const;

const moneyRow = z.object({ name: z.string(), revenue: z.string() });
export const summaryOutput = z.object({
  revenue: z.string().describe("Total revenue for the period, in the company's currency."),
  orders: z.number().int(),
  units: z.number().int(),
  best_month: z.string().nullable().describe("YYYY-MM with the most revenue, or null if there were no sales."),
  by_month: z.array(z.object({ month: z.string(), revenue: z.string(), orders: z.number().int() })),
  top_products: z.array(moneyRow.extend({ units: z.number().int() })).describe("The five products with the most revenue."),
  top_customers: z.array(moneyRow.extend({ email: z.string(), orders: z.number().int() })).describe("The five customers with the most revenue."),
  partial: z.boolean().describe("True if a month had more than 1,000 products or customers, so the top lists use the biggest only. Totals are complete."),
});
export type ReportSummary = z.infer<typeof summaryOutput>;

export const statusOutput = z.object({
  report_id: z.string(),
  year: z.number().int(),
  from_month: z.string().describe("The first month the report covers, YYYY-MM."),
  to_month: z.string().describe("The last month the report covers, YYYY-MM."),
  status: z
    .enum(REPORT_STATUSES)
    .describe(
      "queued or running (being built), awaiting_approval (built; an owner or admin must approve it), published, refused (cancelled, or someone lost the right; see reason), expired (not approved in time) or failed (see reason).",
    ),
  finished: z.boolean().describe("True when nothing more will happen to this report."),
  waiting_for_confirmation: z.boolean().describe("True while a large report waits for the person who started it to confirm its size in their client's form."),
  progress: z.object({ done: z.number().int(), total: z.number().int() }).describe("Months read so far, out of the months in the report."),
  current_step: z.string().nullable().describe("The step in progress, e.g. 'read month 2026-03' or 'wait for approval'."),
  started_by_you: z.boolean(),
  reason: z.string().nullable(),
  error: z.string().nullable().describe("The Workflow engine's error for a run that failed, if any."),
  summary: summaryOutput.nullable().describe("A short summary of the report, once it is built."),
  published_at: z.string().nullable(),
});
export type ReportStatusOutput = z.infer<typeof statusOutput>;
