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
  updated_at: string;
  // Only for a report started as a task (migration 0014); otherwise all null.
  from_month: string | null;
  to_month: string | null;
  input_state: InputState | null;
  order_count: number | null;
  cancelled_at: string | null;
}

export type InputState = "none" | "waiting" | "accepted" | "closed";

const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
const RECORD_COLUMNS = `r.report_id::text AS report_id, r.started_by, r.year, r.status, r.current_step, r.report, r.approved_by, r.reason,
  ${utc("r.created_at")} AS created_at, ${utc("r.published_at")} AS published_at,
  ${utc("greatest(r.updated_at, t.updated_at)")} AS updated_at,
  t.from_month, t.to_month, t.input_state, t.order_count, ${utc("t.cancelled_at")} AS cancelled_at`;
// A report and, if it was started as a task, its task row.
const RECORD = "sales_reports AS r LEFT JOIN report_tasks AS t ON t.org_id = r.org_id AND t.task_id = r.report_id";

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
      `SELECT ${RECORD_COLUMNS} FROM ${RECORD} WHERE r.org_id = $1 AND r.year = $2 AND r.status IN ('queued', 'running', 'awaiting_approval')`,
      [orgId, record.year],
    );
    if (!open) throw error;
    throw new ReportAlreadyOpenError(open);
  }
}

export async function readReport(query: Query, orgId: string, reportId: string, lock = false): Promise<ReportRecord | null> {
  const [row] = await query<ReportRecord>(`SELECT ${RECORD_COLUMNS} FROM ${RECORD} WHERE r.org_id = $1 AND r.report_id = $2${lock ? " FOR UPDATE OF r" : ""}`, [orgId, reportId]);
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

// ---- Tasks (migration 0014) ------------------------------------------------------

// In the same transaction as createReport(), so a task always has both rows.
export async function createTask(query: Query, orgId: string, taskId: string, period: { fromMonth: string; toMonth: string }): Promise<void> {
  await query("INSERT INTO report_tasks (org_id, task_id, from_month, to_month) VALUES ($1, $2, $3, $4)", [orgId, taskId, period.fromMonth, period.toMonth]);
}

// How many orders a period holds: the size the confirmation question states.
export async function countOrders(query: Query, orgId: string, fromMonth: string, toMonth: string): Promise<number> {
  const [row] = await query<{ orders: number }>(
    `SELECT count(*)::int AS orders FROM sales
      WHERE org_id = $1 AND sale_date >= $2::date AND sale_date < ($3::date + interval '1 month')`,
    [orgId, `${fromMonth}-01`, `${toMonth}-01`],
  );
  return row?.orders ?? 0;
}

// Asks the size question: the task is input_required from here on. Only for a
// running report, and only once; a repeat finds it already waiting.
export async function askToConfirm(query: Query, orgId: string, taskId: string, orders: number): Promise<void> {
  await query(
    `UPDATE report_tasks AS t SET input_state = 'waiting', order_count = $3, updated_at = now()
       FROM sales_reports AS r
      WHERE t.org_id = $1 AND t.task_id = $2 AND t.input_state = 'none'
        AND r.org_id = t.org_id AND r.report_id = t.task_id AND r.status = 'running'`,
    [orgId, taskId, orders],
  );
}

export async function acceptSize(query: Query, orgId: string, taskId: string): Promise<void> {
  await query("UPDATE report_tasks SET input_state = 'accepted', updated_at = now() WHERE org_id = $1 AND task_id = $2 AND input_state = 'waiting'", [orgId, taskId]);
}

// Cancels a task whose report isn't built yet. Returns false if there was
// nothing left to cancel, so a finished task stays finished. sales_reports has
// no "cancelled" status (0013 may not change), so the row reads "refused" with
// the reason, which is what get_report_status shows; cancelled_at is what
// makes it a cancelled task. "refused" also frees the year for a new report.
export async function cancelTask(query: Query, orgId: string, taskId: string, reason: string): Promise<boolean> {
  if (!(await moveReport(query, orgId, taskId, ["queued", "running"], "refused", { reason }))) return false;
  await query(
    `UPDATE report_tasks SET cancelled_at = now(), updated_at = now(),
            input_state = CASE WHEN input_state = 'waiting' THEN 'closed' ELSE input_state END
      WHERE org_id = $1 AND task_id = $2`,
    [orgId, taskId],
  );
  return true;
}

// The tasks one person started that are waiting for their answer.
export async function tasksWaitingFor(query: Query, orgId: string, userId: string): Promise<string[]> {
  const rows = await query<{ task_id: string }>(
    `SELECT t.task_id::text AS task_id FROM report_tasks AS t JOIN sales_reports AS r ON r.org_id = t.org_id AND r.report_id = t.task_id
      WHERE t.org_id = $1 AND r.started_by = $2 AND t.input_state = 'waiting' AND r.status = 'running'`,
    [orgId, userId],
  );
  return rows.map((row) => row.task_id);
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
