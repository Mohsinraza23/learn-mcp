import type { ReportStatusOutput } from "../../src/reports/results";

// get_report_status answers for the widget tests: one still being built, and
// one finished, with the given product and customer name in it.
export const runningReport: ReportStatusOutput = {
  report_id: "00000000-0000-4000-8000-000000000000",
  year: 2026,
  from_month: "2026-01",
  to_month: "2026-12",
  status: "running",
  finished: false,
  waiting_for_confirmation: false,
  progress: { done: 3, total: 12 },
  current_step: "read month 2026-04",
  started_by_you: true,
  reason: null,
  error: null,
  summary: null,
  published_at: null,
};

export const builtReport = (name: string): ReportStatusOutput => ({
  ...runningReport,
  status: "awaiting_approval",
  progress: { done: 12, total: 12 },
  current_step: "wait for approval",
  summary: {
    revenue: "30.00",
    orders: 2,
    units: 5,
    best_month: "2026-03",
    by_month: [
      { month: "2026-02", revenue: "10.00", orders: 1 },
      { month: "2026-03", revenue: "20.00", orders: 1 },
    ],
    top_products: [{ name, revenue: "30.00", units: 5 }],
    top_customers: [{ name, email: "x@example.test", revenue: "30.00", orders: 2 }],
    partial: false,
  },
});
