import { money, type SalesReport } from "./report";
import type { ReportSummary } from "./results";

// The short form of a report that fits a model's context: totals, every
// month, and the top five products and customers.
export function summarize(report: SalesReport): ReportSummary {
  const best = report.by_month.reduce<{ month: string; revenue_cents: number } | null>((top, m) => (m.revenue_cents > (top?.revenue_cents ?? 0) ? m : top), null);
  return {
    revenue: money(report.revenue_cents),
    orders: report.orders,
    units: report.units,
    best_month: best?.month ?? null,
    by_month: report.by_month.map((m) => ({ month: m.month, revenue: money(m.revenue_cents), orders: m.orders })),
    top_products: report.top_products.slice(0, 5).map((p) => ({ name: p.name, revenue: money(p.revenue_cents), units: p.units })),
    top_customers: report.top_customers.slice(0, 5).map((c) => ({ name: c.name, email: c.email, revenue: money(c.revenue_cents), orders: c.orders })),
    partial: report.partial,
  };
}
