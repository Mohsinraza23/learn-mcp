import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { currentRole, routedTenant } from "../authority";
import { neonDatabase } from "../db";
import { dedicatedDatabasesFrom, tenantRouter, type TenantDatabase } from "../tenant-router";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  approvalPayloadSchema,
  APPROVER_ROLES,
  combineMonths,
  money,
  monthsOf,
  reportParamsSchema,
  type MonthTotals,
  type ReportParams,
} from "./report";
import { moveReport, readMonth, readReport, saveReport, setCurrentStep, type ReportStatus } from "./store";

// generate_sales_report: the durable job behind start_sales_report (step 13).
//
// DURABLE EXECUTION. The engine saves what each step.do() returns. If the
// Worker crashes, is redeployed or is put to sleep, run() starts again from
// the top, but every step that already finished hands back its saved result
// instead of running again, so the run carries on where it stopped. Code
// OUTSIDE a step may run more than once and its variables are lost, so all
// reads and writes happen inside steps, and nothing is kept in memory.
//
// The steps, in order (their names are fixed: a name is how the engine finds
// a step's saved result, so it must never depend on the time or randomness):
//   check starter          the starter is still a member; queued -> running
//   read month YYYY-01..12 one month of sales per step: the year, read in pages
//   save report            add the months up; save; running -> awaiting_approval
//   wait for approval      step.waitForEvent("report-approved"), up to 7 days
//   publish                re-check approver and starter; -> published or refused
// plus "mark expired" (no approval in time) and "mark failed" (a step failed
// after all its retries).
//
// WHY EACH STEP IS SAFE TO RETRY (a step may run again after a timeout, a
// lost connection or an engine restart, even if its first try committed):
//   - check starter: its update moves the row only FROM queued, so a second
//     run moves nothing; a refusal moves it only from queued or running.
//   - read month: reads, plus setting current_step while running: the same
//     answer and the same row every time.
//   - save report: one UPDATE of the same row with the same report, from
//     running or awaiting_approval, so a repeat writes identical data.
//   - publish: moves the row only FROM awaiting_approval, so after a
//     successful publish a repeat matches nothing and reads back "published".
//   - mark expired / mark failed: move only from an unfinished status.
// Each step is also one Neon transaction, so a try that fails part-way
// leaves nothing behind.
//
// WHAT HAPPENS WHILE IT WAITS. At "wait for approval" the instance is
// suspended: the engine keeps its saved step results and its status shows
// "waiting". It holds no Worker, no memory and no CPU, and on the free plan it
// doesn't count toward the 100 concurrent instances. When approve_report sends
// the event (or 7 days pass), the engine starts run() again, replays every
// saved step from its stored result, and continues with "publish".

// Reads and writes on Neon: a few tries with back-off, for a sleeping compute
// or a dropped connection, and a timeout per try well below a stuck query's.
const DATABASE_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};

export type ReportOutcome = { status: ReportStatus | "unknown"; reason?: string };

interface StepDeps {
  authDb: D1Database;
  database: TenantDatabase;
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // Params can come from the dashboard or the CLI too, so check them.
    const params = reportParamsSchema.parse(event.payload);
    // Built per step, never kept: a Hyperdrive connectionString is short-lived.
    const deps = (): StepDeps => ({
      authDb: this.env.AUTH_DB,
      database: tenantRouter(neonDatabase(this.env.HYPERDRIVE.connectionString), dedicatedDatabasesFrom(this.env)),
    });

    let current = "check starter";
    try {
      const started = await step.do("check starter", DATABASE_STEP, () => checkStarter(deps(), params));
      if (started.status !== "running") return started;

      const months: MonthTotals[] = [];
      for (const month of monthsOf(params.year)) {
        current = `read month ${month}`;
        months.push(await step.do(current, DATABASE_STEP, () => readMonthStep(deps(), params, month)));
      }

      current = "save report";
      await step.do("save report", DATABASE_STEP, () => saveReportStep(deps(), params, months));

      current = "wait for approval";
      let approval;
      try {
        approval = await step.waitForEvent<{ approverUserId: string; requestId: string }>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      } catch {
        // waitForEvent throws only when the timeout passes.
        const reason = `No owner or admin approved this report within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report to try again.`;
        await step.do("mark expired", DATABASE_STEP, () => finish(deps(), params, "expired", reason));
        return { status: "expired", reason };
      }

      current = "publish";
      return await step.do("publish", DATABASE_STEP, () => publishStep(deps(), params, approval.payload));
    } catch (error) {
      // A step failed after all its retries. Record it on the row, so
      // get_report_status says so, then fail the instance too, so the
      // Workflows dashboard and CLI show the error.
      const reason = `The "${current}" step failed after its retries, so the report was not finished. Start a new report to try again.`;
      await step.do("mark failed", DATABASE_STEP, () => finish(deps(), params, "failed", reason));
      throw error;
    }
  }
}

// ---- The steps ---------------------------------------------------------------

export async function checkStarter(deps: StepDeps, params: ReportParams): Promise<ReportOutcome> {
  const { envelope, reportId } = params;
  // Re-checked now: the role the request had says nothing about today.
  const role = await currentRole(deps.authDb, envelope);
  const tenant = await routedTenant(deps.authDb, envelope.orgId);
  return deps.database.forTenant(
    tenant,
    async (query) => {
      const record = await readReport(query, envelope.orgId, reportId, true);
      // No such report in the envelope's company, or someone else's: touch nothing.
      if (!record || record.started_by !== envelope.userId) return { status: "unknown" as const };
      if (record.status !== "queued" && record.status !== "running") return { status: record.status };
      if (role === null) {
        const reason = "The person who started this report is no longer a member of this company, so it was not built.";
        await moveReport(query, envelope.orgId, reportId, ["queued", "running"], "refused", { reason });
        return { status: "refused" as const, reason };
      }
      await moveReport(query, envelope.orgId, reportId, ["queued"], "running", { currentStep: "check starter" });
      return { status: "running" as const };
    },
    { write: true },
  );
}

async function readMonthStep(deps: StepDeps, params: ReportParams, month: string): Promise<MonthTotals> {
  const { orgId } = params.envelope;
  const tenant = await routedTenant(deps.authDb, orgId);
  return deps.database.forTenant(
    tenant,
    async (query) => {
      await setCurrentStep(query, orgId, params.reportId, `read month ${month}`);
      return readMonth(query, orgId, month);
    },
    { write: true },
  );
}

async function saveReportStep(deps: StepDeps, params: ReportParams, months: MonthTotals[]): Promise<{ saved: boolean; revenue: string; orders: number }> {
  const { orgId } = params.envelope;
  const report = combineMonths(params.year, months);
  const tenant = await routedTenant(deps.authDb, orgId);
  const saved = await deps.database.forTenant(tenant, (query) => saveReport(query, orgId, params.reportId, report), { write: true });
  // A small result: the report itself lives in Neon, not in the engine.
  return { saved, revenue: money(report.revenue_cents), orders: report.orders };
}

export async function publishStep(deps: StepDeps, params: ReportParams, payload: unknown): Promise<ReportOutcome> {
  const { envelope, reportId } = params;
  const tenant = await routedTenant(deps.authDb, envelope.orgId);
  const approval = approvalPayloadSchema.safeParse(payload);

  // Authority at run time: re-read BOTH people's roles right before the
  // consequential action. The approval may be days old, and either person
  // may have been demoted or removed since.
  let reason: string | null = null;
  let approver: string | undefined;
  if (!approval.success) {
    reason = "The approval could not be read, so the report was not published. Ask an owner or admin to approve it again with a new report.";
  } else {
    approver = approval.data.approverUserId;
    const approverRole = await currentRole(deps.authDb, { orgId: envelope.orgId, userId: approver });
    const starterRole = await currentRole(deps.authDb, envelope);
    if (approverRole === null) {
      reason = "The person who approved this report is no longer a member of this company, so it was not published. Start a new report and have a current owner or admin approve it.";
    } else if (!(APPROVER_ROLES as readonly string[]).includes(approverRole)) {
      reason = `The person who approved this report is no longer an owner or admin of this company (now ${approverRole}), so it was not published. Start a new report and have a current owner or admin approve it.`;
    } else if (starterRole === null) {
      reason = "The person who started this report is no longer a member of this company, so it was not published.";
    }
  }

  return deps.database.forTenant(
    tenant,
    async (query) => {
      if (reason !== null) {
        const moved = await moveReport(query, envelope.orgId, reportId, ["awaiting_approval"], "refused", { reason, ...(approver ? { approvedBy: approver } : {}) });
        if (moved) return { status: "refused" as const, reason };
      } else if (await moveReport(query, envelope.orgId, reportId, ["awaiting_approval"], "published", { approvedBy: approver })) {
        return { status: "published" as const };
      }
      // Nothing moved: a repeat of this step after it committed. Report what
      // the first try decided.
      const record = await readReport(query, envelope.orgId, reportId);
      return { status: record?.status ?? ("unknown" as const), ...(record?.reason ? { reason: record.reason } : {}) };
    },
    { write: true },
  );
}

async function finish(deps: StepDeps, params: ReportParams, status: "expired" | "failed", reason: string): Promise<boolean> {
  const { orgId } = params.envelope;
  const tenant = await routedTenant(deps.authDb, orgId);
  return deps.database.forTenant(tenant, (query) => moveReport(query, orgId, params.reportId, ["queued", "running", "awaiting_approval"], status, { reason }), {
    write: true,
  });
}
