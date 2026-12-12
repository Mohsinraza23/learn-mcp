import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeError } from "../db";
import { recoverable, toolError, TRY_AGAIN } from "../errors";
import { rateLimited, RATE_LIMIT_NOTE } from "../rate-limit";
import { isAdmin, tenantEnvelope } from "../tenant";
import type { ToolDeps } from "../tools";
import { APPROVAL_TIMEOUT, money, type SalesReport } from "./report";
import { createReport, FINISHED, moveReport, readReport, ReportAlreadyOpenError, type ReportRecord } from "./store";

// The three report tools (step 13). start_sales_report records the report and
// starts a generate_sales_report Workflow run (src/reports/workflow.ts),
// answering at once with the report_id; get_report_status reads how far it
// got; approve_report sends the approval event the run's publish step waits
// for. The company and user always come from the request's tenant context,
// never from arguments, and every read goes through the tenant router, so a
// report_id from another company reads exactly like one that doesn't exist.

// Each call starts a new run (unless one for that year is already open). Not
// idempotent; not destructive: it only adds a report.
const STARTS_WORK = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Sends one approval; a second call finds the report no longer waiting and
// changes nothing. Publishing makes the report final for the company but
// deletes or overwrites nothing.
const APPROVES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const onlyThese = (tool: string, takes: string) => ({
  error: (issue: { code: string; keys?: string[] }) =>
    issue.code === "unrecognized_keys"
      ? `Unknown argument(s): ${(issue.keys ?? []).join(", ")}. ${tool} takes ${takes}, and always acts on the company you connected to.`
      : undefined,
});

const thisYear = () => new Date().getUTCFullYear();
const YEAR_ERROR = "year must be a whole year from 2000 to this year, such as 2026.";

const startInput = z.strictObject(
  {
    year: z
      .number({ error: YEAR_ERROR })
      .int(YEAR_ERROR)
      .min(2000, YEAR_ERROR)
      .refine((y) => y <= thisYear(), YEAR_ERROR)
      .describe("The calendar year to report on, January to December, e.g. 2026."),
  },
  onlyThese("start_sales_report", "only year"),
);
type StartInput = z.infer<typeof startInput>;

const reportIdInput = (tool: string) =>
  z.strictObject(
    { report_id: z.uuid({ error: "report_id must be the report_id that start_sales_report returned." }).describe("The report_id start_sales_report returned.") },
    onlyThese(tool, "only report_id"),
  );
type ReportIdInput = { report_id: string };

const STATUSES = ["queued", "running", "awaiting_approval", "published", "refused", "expired", "failed"] as const;

const startOutput = z.object({
  report_id: z.string().describe("Pass this to get_report_status and approve_report."),
  year: z.number().int(),
  status: z.enum(STATUSES),
  already_open: z.boolean().describe("True when a report for this year was already in progress, so no new one was started."),
});

const moneyRow = z.object({ name: z.string(), revenue: z.string() });
const summaryOutput = z.object({
  revenue: z.string().describe("Total revenue for the year, in the company's currency."),
  orders: z.number().int(),
  units: z.number().int(),
  best_month: z.string().nullable().describe("YYYY-MM with the most revenue, or null if there were no sales."),
  by_month: z.array(z.object({ month: z.string(), revenue: z.string(), orders: z.number().int() })),
  top_products: z.array(moneyRow.extend({ units: z.number().int() })).describe("The five products with the most revenue."),
  top_customers: z.array(moneyRow.extend({ email: z.string(), orders: z.number().int() })).describe("The five customers with the most revenue."),
  partial: z.boolean().describe("True if a month had more than 1,000 products or customers, so the top lists use the biggest only. Totals are complete."),
});

const statusOutput = z.object({
  report_id: z.string(),
  year: z.number().int(),
  status: z.enum(STATUSES).describe(
    "queued or running (being built), awaiting_approval (built; an owner or admin must approve it), published, refused (someone lost the right; see reason), expired (not approved in time) or failed (see reason).",
  ),
  finished: z.boolean().describe("True when nothing more will happen to this report."),
  current_step: z.string().nullable().describe("The step in progress, e.g. 'read month 2026-03' or 'wait for approval'."),
  started_by_you: z.boolean(),
  reason: z.string().nullable(),
  error: z.string().nullable().describe("The Workflow engine's error for a run that failed, if any."),
  summary: summaryOutput.nullable().describe("A short summary of the report, once it is built."),
  published_at: z.string().nullable(),
});

const approveOutput = z.object({
  report_id: z.string(),
  status: z.enum(STATUSES),
  approval_sent: z.boolean(),
});

function summarize(report: SalesReport) {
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

const notFound = (reportId: string) =>
  toolError(`No report ${reportId} was found in this company. Check the report_id that start_sales_report returned.`);

export function registerReportTools(server: McpServer, { tenant, database, userState, reportRuns }: ToolDeps): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a sales report",
      description: `Starts building the year-end sales report for one calendar year of the company this connection works in, in the background, and returns a report_id at once. The report totals revenue, orders and units by month, product and customer. Building takes seconds to a minute; then it waits for an owner or admin to approve it with approve_report (up to ${APPROVAL_TIMEOUT}) before it is published. Check progress with get_report_status. Any member may start one; only one report per year can be in progress, and asking again returns that one. ${RATE_LIMIT_NOTE}`,
      inputSchema: startInput,
      outputSchema: startOutput,
      annotations: STARTS_WORK,
    },
    recoverable(tenant, "start_sales_report", TRY_AGAIN, rateLimited(userState, async ({ year }: StartInput) => {
      const reportId = crypto.randomUUID();
      // 1. The report row first, so the run always finds it.
      try {
        await database.forTenant(tenant, (query) => createReport(query, tenant.orgId, { reportId, startedBy: tenant.userId, year }), { write: true });
      } catch (error) {
        if (!(error instanceof ReportAlreadyOpenError)) throw error;
        const open = error.existing;
        return {
          content: [{ type: "text" as const, text: `A ${open.year} report is already in progress (report ${open.report_id}, ${open.status}), so no new one was started. Call get_report_status with this report_id.` }],
          structuredContent: { report_id: open.report_id, year: open.year, status: open.status, already_open: true },
        };
      }

      // 2. Then the Workflow run, carrying the tenant envelope from this
      //    request's verified context. Its instance ID is the report_id.
      try {
        await reportRuns.start(reportId, { v: 1, envelope: tenantEnvelope(tenant), reportId, year });
      } catch (error) {
        console.error({ event: "report_start_failed", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, reportId, error: describeError(error) });
        await database.forTenant(
          tenant,
          (query) => moveReport(query, tenant.orgId, reportId, ["queued"], "failed", { reason: "The report's background job could not be started. Start the report again." }),
          { write: true },
        );
        return toolError(`The report could not be started (report ${reportId} is marked failed). ${TRY_AGAIN}`);
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Report ${reportId} for ${year} started. It is built in the background; call get_report_status with this report_id in a few seconds. When it is built, an owner or admin approves it with approve_report.`,
          },
        ],
        structuredContent: { report_id: reportId, year, status: "queued" as const, already_open: false },
      };
    })),
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Reports how a sales report in this company is going: its status, the step in progress, any error, and once it is built a short summary (revenue, orders, best month, top products and customers). Call again after a few seconds while finished is false and the status is queued or running.",
      inputSchema: reportIdInput("get_report_status"),
      outputSchema: statusOutput,
      annotations: READ_ONLY,
    },
    recoverable(tenant, "get_report_status", TRY_AGAIN, async ({ report_id }: ReportIdInput) => {
      const record = await database.forTenant(tenant, (query) => readReport(query, tenant.orgId, report_id));
      if (!record) return notFound(report_id);
      const finished = FINISHED.includes(record.status);
      // The engine's own view only while the row says the run is going, to
      // surface an error the row doesn't show yet.
      const engine = finished ? null : await reportRuns.status(report_id).catch(() => null);
      const error = engine?.error ?? null;

      const summary = record.report ? summarize(record.report) : null;
      return {
        content: [{ type: "text" as const, text: statusText(record, summary, error) }],
        structuredContent: {
          report_id: record.report_id,
          year: record.year,
          status: record.status,
          finished,
          current_step: record.current_step,
          started_by_you: record.started_by === tenant.userId,
          reason: record.reason,
          error,
          summary,
          published_at: record.published_at,
        },
      };
    }),
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description: `Approves a built sales report in this company so it is published. Only an owner or admin may approve, and only a report whose status is awaiting_approval (check with get_report_status first and show the user the summary). The run re-checks right before publishing that the approver is still an owner or admin and the starter still a member. ${RATE_LIMIT_NOTE}`,
      inputSchema: reportIdInput("approve_report"),
      outputSchema: approveOutput,
      annotations: APPROVES,
    },
    recoverable(tenant, "approve_report", TRY_AGAIN, rateLimited(userState, async ({ report_id }: ReportIdInput) => {
      if (!isAdmin(tenant)) {
        return toolError(
          "Forbidden (403): only an owner or admin of this company can approve a report, and you are a member. Calling again won't help: tell the user to ask one of their company's admins.",
        );
      }
      const record = await database.forTenant(tenant, (query) => readReport(query, tenant.orgId, report_id));
      if (!record) return notFound(report_id);
      if (record.status === "queued" || record.status === "running") {
        return toolError(`Report ${report_id} is still being built (${record.current_step ?? record.status}), so there is nothing to approve yet. Call get_report_status and approve it once its status is awaiting_approval.`);
      }
      if (record.status !== "awaiting_approval") {
        return toolError(`Report ${report_id} is ${record.status}${record.reason ? ` (${record.reason})` : ""}, so it can't be approved.`);
      }

      await reportRuns.approve(report_id, { approverUserId: tenant.userId, requestId: tenant.requestId });
      return {
        content: [
          {
            type: "text" as const,
            text: `Approval sent for report ${report_id}. The run re-checks your role and the starter's membership, then publishes it; call get_report_status in a few seconds to confirm it is published.`,
          },
        ],
        structuredContent: { report_id, status: record.status, approval_sent: true },
      };
    })),
  );
}

function statusText(record: ReportRecord, summary: ReturnType<typeof summarize> | null, error: string | null): string {
  const lines = [`Report ${record.report_id} (${record.year}): ${record.status}${record.current_step ? `, at "${record.current_step}"` : ""}.`];
  if (record.reason) lines.push(`Reason: ${record.reason}`);
  if (error) lines.push(`Engine error: ${error}`);
  if (summary) {
    lines.push(`Revenue ${summary.revenue} from ${summary.orders} order(s) and ${summary.units} unit(s); best month ${summary.best_month ?? "none"}.`);
    if (summary.top_products[0]) lines.push(`Top product: ${summary.top_products[0].name} (${summary.top_products[0].revenue}).`);
    if (summary.top_customers[0]) lines.push(`Top customer: ${summary.top_customers[0].name} (${summary.top_customers[0].revenue}).`);
  }
  if (record.status === "awaiting_approval") lines.push("Waiting for an owner or admin to approve it with approve_report.");
  if (record.status === "queued" || record.status === "running") lines.push("Not finished yet; check again in a few seconds.");
  return lines.join("\n");
}
