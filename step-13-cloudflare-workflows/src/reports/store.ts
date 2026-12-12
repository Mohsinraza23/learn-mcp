import type { Query } from "../db";
import { MONTH_ROW_CAP, type CustomerTotal, type MonthTotals, type ProductTotal, type SalesReport } from "./report";

// The SQL of the sales_reports table (migration 0013) and the month queries
// the Workflow reads the year with. Every function runs inside a transaction
// from database.forTenant(), so row-level security already limits it to one
// company; the org_id = $1 filters are the second guard, as everywhere else.
//
// Every update names the status(es) it moves FROM. That is what makes each
// Workflow step safe to run twice: the second run finds the row already
// moved, and its WHERE clause matches nothing.

export type ReportStatus = "queued" | "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";
export const FINISHED: readonly ReportStatus[] = ["published", "refused", "expired", "failed"];

export interface ReportRecord {
  report_id: string;
  started_by: string;
  year: number;
  status: ReportStatus;
  current_step: string | null;
  report: SalesReport | null;
  approved_by: string | null;
  reason: string | null;
  created_at: string;
  published_at: string | null;
}

const RECORD_COLUMNS = `report_id::text AS report_id, started_by, year, status, current_step, report, approved_by, reason,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
  to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at`;

// Thrown when the company already has an unfinished report for that year
// (the partial unique index sales_reports_one_open_per_year).
export class ReportAlreadyOpenError extends Error {
  constructor(readonly existing: ReportRecord) {
    super(`Report ${existing.report_id} for ${existing.year} is already ${existing.status}.`);
  }
}

export async function createReport(query: Query, orgId: string, record: { reportId: string; startedBy: string; year: number }): Promise<void> {
  try {
    // A savepoint, so a unique violation leaves the transaction usable for
    // the read below.
    await query("SAVEPOINT create_report");
    await query("INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, $3, $4)", [orgId, record.reportId, record.startedBy, record.year]);
  } catch (error) {
    if ((error as { code?: string }).code !== "23505") throw error;
    await query("ROLLBACK TO SAVEPOINT create_report");
    const [open] = await query<ReportRecord>(
      `SELECT ${RECORD_COLUMNS} FROM sales_reports WHERE org_id = $1 AND year = $2 AND status IN ('queued', 'running', 'awaiting_approval')`,
      [orgId, record.year],
    );
    if (!open) throw error;
    throw new ReportAlreadyOpenError(open);
  }
}

export async function readReport(query: Query, orgId: string, reportId: string, lock = false): Promise<ReportRecord | null> {
  const [row] = await query<ReportRecord>(`SELECT ${RECORD_COLUMNS} FROM sales_reports WHERE org_id = $1 AND report_id = $2${lock ? " FOR UPDATE" : ""}`, [orgId, reportId]);
  return row ?? null;
}

// Moves the report FROM one of `from` TO `status`. Returns false when the row
// was not in one of those statuses: a repeat, or a run already finished.
export async function moveReport(
  query: Query,
  orgId: string,
  reportId: string,
  from: readonly ReportStatus[],
  status: ReportStatus,
  extra: { currentStep?: string | null; reason?: string; approvedBy?: string } = {},
): Promise<boolean> {
  const rows = await query(
    `UPDATE sales_reports
        SET status = $4,
            current_step = $5,
            reason = coalesce($6, reason),
            approved_by = coalesce($7, approved_by),
            published_at = CASE WHEN $4 = 'published' THEN now() ELSE published_at END,
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = ANY($3::text[])
      RETURNING report_id`,
    [orgId, reportId, from, status, extra.currentStep ?? null, extra.reason ?? null, extra.approvedBy ?? null],
  );
  return rows.length > 0;
}

// Shows which step is running, for get_report_status. Only while running.
export async function setCurrentStep(query: Query, orgId: string, reportId: string, step: string): Promise<void> {
  await query("UPDATE sales_reports SET current_step = $3, updated_at = now() WHERE org_id = $1 AND report_id = $2 AND status = 'running'", [orgId, reportId, step]);
}

// Saves the finished report and moves running -> awaiting_approval. Run twice,
// the second finds awaiting_approval and writes the same report again.
export async function saveReport(query: Query, orgId: string, reportId: string, report: SalesReport): Promise<boolean> {
  const rows = await query(
    `UPDATE sales_reports
        SET report = $3::jsonb, status = 'awaiting_approval', current_step = 'wait for approval', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')
      RETURNING report_id`,
    [orgId, reportId, JSON.stringify(report)],
  );
  return rows.length > 0;
}

// ---- One month of sales ---------------------------------------------------------

// Money is summed by Postgres in numeric and returned as whole cents in a
// float8, which JavaScript reads as an exact number up to 2^53 cents.
const CENTS = "round(sum(l.quantity * l.unit_price) * 100)::float8";

export async function readMonth(query: Query, orgId: string, month: string): Promise<MonthTotals> {
  const range = [orgId, `${month}-01`];
  const window = "s.org_id = $1 AND s.sale_date >= $2::date AND s.sale_date < ($2::date + interval '1 month')";
  const join = "FROM sales AS s JOIN sale_lines AS l ON l.org_id = s.org_id AND l.sale_id = s.sale_id";

  const [totals] = await query<{ orders: number; units: number; revenue_cents: number }>(
    `SELECT count(DISTINCT s.sale_id)::int AS orders, coalesce(sum(l.quantity), 0)::int AS units, coalesce(${CENTS}, 0) AS revenue_cents
     ${join} WHERE ${window}`,
    range,
  );
  const products = await query<ProductTotal>(
    `SELECT p.name, sum(l.quantity)::int AS units, ${CENTS} AS revenue_cents
     ${join} JOIN products AS p ON p.org_id = l.org_id AND p.product_id = l.product_id
     WHERE ${window} GROUP BY p.product_id, p.name ORDER BY revenue_cents DESC, p.name LIMIT ${MONTH_ROW_CAP + 1}`,
    range,
  );
  const customers = await query<CustomerTotal>(
    `SELECT c.name, c.email, count(DISTINCT s.sale_id)::int AS orders, ${CENTS} AS revenue_cents
     ${join} JOIN customers AS c ON c.org_id = s.org_id AND c.customer_id = s.customer_id
     WHERE ${window} GROUP BY c.customer_id, c.name, c.email ORDER BY revenue_cents DESC, c.email LIMIT ${MONTH_ROW_CAP + 1}`,
    range,
  );
  return {
    month,
    orders: totals?.orders ?? 0,
    units: totals?.units ?? 0,
    revenue_cents: totals?.revenue_cents ?? 0,
    products: products.slice(0, MONTH_ROW_CAP),
    customers: customers.slice(0, MONTH_ROW_CAP),
    partial: products.length > MONTH_ROW_CAP || customers.length > MONTH_ROW_CAP,
  };
}
