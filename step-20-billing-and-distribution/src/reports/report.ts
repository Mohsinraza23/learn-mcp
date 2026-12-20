import { z } from "zod";
import { planSchema } from "../billing/plans";
import { tenantEnvelopeSchema } from "../tenant";

// The shapes the report Workflow (src/reports/workflow.ts), its store and its
// tools share. Everything a step returns is saved by the Workflow engine and
// must be plain, serializable data well under its 1 MiB per-step limit: money
// is kept in whole cents (numbers), never as Decimal objects.

// The Workflow's params: the step 7 tenant envelope from the request that
// started the run, plus what to build. Checked with Zod when the run begins,
// because a Workflow can also be started from the dashboard or the CLI.
export const reportParamsSchema = z.strictObject({
  v: z.literal(1),
  envelope: tenantEnvelopeSchema,
  reportId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
  // The plan the report was started on (step 20). Left out: the free plan.
  plan: planSchema.optional(),
  // Only for a report started as a task (step 14): the months it covers, and
  // whether the run must ask the starter to confirm its size first. Left out
  // by start_sales_report, which always builds one calendar year.
  task: z.strictObject({ fromMonth: z.string(), toMonth: z.string(), confirm: z.boolean() }).optional(),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

// The approval event approve_report sends, and the one waitForEvent waits for.
// Event types allow letters, digits, - and _ only (no dots).
export const APPROVAL_EVENT = "report-approved";
export const approvalPayloadSchema = z.strictObject({
  approverUserId: z.string().min(1),
  requestId: z.string().min(1),
});
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;

// The event that wakes a task waiting for its size to be confirmed (step 14).
// answer:   the starter's answer, sent by tasks/update
// recheck:  remove_member removed the starter; carries no answer, only a
//           reason for the run to look at the membership again
export const CONFIRMATION_EVENT = "report-confirmation";
export const confirmationPayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("answer"), userId: z.string().min(1), accepted: z.boolean(), requestId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("recheck"), requestId: z.string().min(1) }),
]);
export type ConfirmationPayload = z.infer<typeof confirmationPayloadSchema>;

// How long a task waits for that answer before it is cancelled.
export const CONFIRMATION_TIMEOUT = "24 hours";

// A report of more months than this asks before it is built; one of more than
// MAX_MONTHS is refused, which also bounds the "save report" step's CPU time.
export const CONFIRM_OVER_MONTHS = 12;
export const MAX_MONTHS = 24;

// How long a finished report waits for an admin. A paused run costs nothing,
// so this is a business rule, not a cost: a year-end report nobody approves
// in a week is stale, and its row says "expired" instead of waiting forever.
export const APPROVAL_TIMEOUT = "7 days";

// The roles that may approve, re-checked by the publish step.
export const APPROVER_ROLES = ["owner", "admin"] as const;

// ---- One month: what each "read month" step saves -----------------------------

// A cap per month on the product and customer rows a step saves, so one
// step's result stays far below the engine's 1 MiB limit. A month with more
// marks the report partial instead of failing.
export const MONTH_ROW_CAP = 1000;

export interface ProductTotal {
  name: string;
  units: number;
  revenue_cents: number;
}
export interface CustomerTotal {
  name: string;
  email: string;
  orders: number;
  revenue_cents: number;
}
export interface MonthTotals {
  month: string; // YYYY-MM
  orders: number;
  units: number;
  revenue_cents: number;
  products: ProductTotal[];
  customers: CustomerTotal[];
  partial: boolean;
}

// ---- The report: what the "save report" step writes to Neon -------------------

export const TOP_N = 20;

export interface SalesReport {
  year: number;
  orders: number;
  units: number;
  revenue_cents: number;
  by_month: { month: string; orders: number; units: number; revenue_cents: number }[];
  top_products: ProductTotal[];
  top_customers: CustomerTotal[];
  product_count: number;
  customer_count: number;
  // True when a month had more than MONTH_ROW_CAP products or customers, so
  // the top lists and counts are computed from the biggest ones only. The
  // monthly and yearly totals are always complete.
  partial: boolean;
}

export const monthsOf = (year: number): string[] => Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);

// Every month from one YYYY-MM to another, both included.
export function monthsBetween(from: string, to: string): string[] {
  const index = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
  const first = index(from);
  return Array.from({ length: Math.max(0, index(to) - first + 1) }, (_, i) => {
    const n = first + i;
    return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;
  });
}

// The months a report covers: a task's own period, or its calendar year.
export const reportMonths = (r: { year: number; from_month: string | null; to_month: string | null }): string[] =>
  r.from_month && r.to_month ? monthsBetween(r.from_month, r.to_month) : monthsOf(r.year);

// Real progress, from the step the run is in: how many months are read.
export function progressOf(r: { year: number; from_month: string | null; to_month: string | null; current_step: string | null; report: unknown }): { done: number; total: number } {
  const months = reportMonths(r);
  if (r.report) return { done: months.length, total: months.length };
  const at = months.indexOf(r.current_step?.replace("read month ", "") ?? "");
  return { done: Math.max(0, at), total: months.length };
}

const byRevenue = <T extends { revenue_cents: number }>(key: (t: T) => string) => (a: T, b: T) =>
  b.revenue_cents - a.revenue_cents || key(a).localeCompare(key(b));

// Adds the months up (twelve, or a task's period of up to 24). Pure and cheap (a few thousand small objects at
// most), so it runs inside the "save report" step and stays within the free
// plan's 10 ms of CPU per step.
export function combineMonths(year: number, months: MonthTotals[]): SalesReport {
  const products = new Map<string, ProductTotal>();
  const customers = new Map<string, CustomerTotal>();
  for (const month of months) {
    for (const p of month.products) {
      const total = products.get(p.name) ?? { name: p.name, units: 0, revenue_cents: 0 };
      total.units += p.units;
      total.revenue_cents += p.revenue_cents;
      products.set(p.name, total);
    }
    for (const c of month.customers) {
      const total = customers.get(c.email) ?? { name: c.name, email: c.email, orders: 0, revenue_cents: 0 };
      total.orders += c.orders;
      total.revenue_cents += c.revenue_cents;
      customers.set(c.email, total);
    }
  }
  const sum = (pick: (m: MonthTotals) => number) => months.reduce((n, m) => n + pick(m), 0);
  return {
    year,
    orders: sum((m) => m.orders),
    units: sum((m) => m.units),
    revenue_cents: sum((m) => m.revenue_cents),
    by_month: months.map(({ month, orders, units, revenue_cents }) => ({ month, orders, units, revenue_cents })),
    top_products: [...products.values()].sort(byRevenue((p) => p.name)).slice(0, TOP_N),
    top_customers: [...customers.values()].sort(byRevenue((c) => c.email)).slice(0, TOP_N),
    product_count: products.size,
    customer_count: customers.size,
    partial: months.some((m) => m.partial),
  };
}

// Cents as the amount people read: 123456 -> "1234.56".
export const money = (cents: number): string => {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};
