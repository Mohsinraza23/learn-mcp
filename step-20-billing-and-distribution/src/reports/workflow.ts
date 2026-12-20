import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { jobEntry, writeAudit } from "../audit";
import { currentRole, routedTenant } from "../authority";
import { isLowerPlan, PLAN_ENDED_REASON } from "../billing/plans";
import { readPlan } from "../billing/store";
import { describeError, neonDatabase, type Query } from "../db";
import { dedicatedDatabasesFrom, tenantRouter, type TenantDatabase } from "../tenant-router";
import { traced } from "../trace";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  approvalPayloadSchema,
  APPROVER_ROLES,
  combineMonths,
  CONFIRMATION_EVENT,
  CONFIRMATION_TIMEOUT,
  confirmationPayloadSchema,
  money,
  monthsBetween,
  monthsOf,
  reportParamsSchema,
  type MonthTotals,
  type ReportParams,
} from "./report";
import { acceptSize, askToConfirm, cancelTask, countOrders, moveReport, readMonth, readReport, saveReport, setCurrentStep, type ReportStatus } from "./store";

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
//   ask to confirm         only for a task of more than a year (step 14): count
//                          the orders and ask; the task is input_required
//   wait for confirmation  step.waitForEvent("report-confirmation"), 24 hours
//   apply confirmation     re-check the starter; carry on, or cancel the task
//   read month YYYY-MM     one month of sales per step: the period, read in pages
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
      const started = await step.do("check starter", DATABASE_STEP, () => observed("check starter", params, () => checkStarter(deps(), params)));
      if (started.status !== "running") return started;

      if (params.task?.confirm) {
        current = "ask to confirm";
        const asked = await step.do("ask to confirm", DATABASE_STEP, () => observed("ask to confirm", params, () => askToConfirmStep(deps(), params)));
        if (asked.refused) return { status: "refused", reason: asked.refused };
        // A loop, because a wake-up may carry no answer (a "recheck" for
        // someone who is a member after all). Each round has its own fixed
        // step names, as the engine needs.
        let decision: Confirmation = { decided: false };
        for (let round = 1; !decision.decided && round <= MAX_CONFIRMATION_ROUNDS; round++) {
          const suffix = round === 1 ? "" : ` ${round}`;
          current = `wait for confirmation${suffix}`;
          let payload: unknown = null;
          try {
            payload = (await step.waitForEvent<Record<string, string>>(current, { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT })).payload;
          } catch {
            // Only the timeout throws. The step below still runs: it decides
            // why the task ends (nobody answered, or the starter is gone).
          }
          const timedOut = payload === null;
          current = `apply confirmation${suffix}`;
          decision = await step.do(current, DATABASE_STEP, () => observed(current, params, () => applyConfirmationStep(deps(), params, timedOut ? null : payload, round)));
        }
        if (decision.outcome) return decision.outcome;
      }

      const months: MonthTotals[] = [];
      for (const month of params.task ? monthsBetween(params.task.fromMonth, params.task.toMonth) : monthsOf(params.year)) {
        current = `read month ${month}`;
        const read = await step.do(current, DATABASE_STEP, () => observed(current, params, () => readMonthStep(deps(), params, month)));
        if ("refused" in read) return { status: "refused", reason: read.refused };
        months.push(read);
      }

      current = "save report";
      const { saved, refused } = await step.do("save report", DATABASE_STEP, () => observed("save report", params, () => saveReportStep(deps(), params, months)));
      if (refused) return { status: "refused", reason: refused };
      // Nothing was saved because the report is no longer running: it was
      // cancelled while this run went on (its terminate() call didn't get
      // through). Stop here; there is nothing to approve.
      if (!saved) return { status: "refused", reason: "The report was cancelled before it was saved." };

      current = "wait for approval";
      let approval;
      try {
        approval = await step.waitForEvent<{ approverUserId: string; requestId: string }>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      } catch {
        // waitForEvent throws only when the timeout passes.
        const reason = `No owner or admin approved this report within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report to try again.`;
        await step.do("mark expired", DATABASE_STEP, () => observed("mark expired", params, () => finish(deps(), params, "expired", reason)));
        return { status: "expired", reason };
      }

      current = "publish";
      return await step.do("publish", DATABASE_STEP, () => observed("publish", params, () => publishStep(deps(), params, approval.payload)));
    } catch (error) {
      // A step failed after all its retries. Record it on the row, so
      // get_report_status says so, then fail the instance too, so the
      // Workflows dashboard and CLI show the error.
      const reason = `The "${current}" step failed after its retries, so the report was not finished. Start a new report to try again.`;
      await step.do("mark failed", DATABASE_STEP, () => observed("mark failed", params, () => finish(deps(), params, "failed", reason)));
      throw error;
    }
  }
}

// ---- Seeing the steps (step 17) ------------------------------------------------

// A span and a log line for each try of each step. A step the engine replays
// from its saved result doesn't run, so it writes nothing: two lines with the
// same step are two real tries. The request ID is the one of the tool call that
// started the report, which may be days ago.
async function observed<T>(name: string, { envelope, reportId }: ReportParams, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const line = { event: "report_step", requestId: envelope.requestId, orgId: envelope.orgId, userId: envelope.userId, reportId, step: name };
  try {
    const result = await traced("workflow.step", { "app.step": name, "app.report_id": reportId, "app.org_id": envelope.orgId, "app.request_id": envelope.requestId }, work);
    console.log({ ...line, outcome: "ok", durationMs: Date.now() - started });
    return result;
  } catch (error) {
    console.error({ ...line, outcome: "failed", durationMs: Date.now() - started, error: describeError(error) });
    throw error;
  }
}

// ---- The steps ---------------------------------------------------------------

// Authority at run time (step 16): a report can run for minutes, with retries,
// and reading a company's sales or saving its report is work done in the
// starter's name. So each of those steps asks again, inside its own
// transaction and right before it acts. Returns why the report stopped, or
// null to go on.
//
// Since step 20 it also asks whether the company still has the plan the report
// was started on, so a cancelled plan's queued work stops here too. A report
// that is already built may still be approved and published: that reads nothing
// more, and the company paid for the building.
async function stopIfNotAllowed(query: Query, deps: StepDeps, { envelope, reportId, plan }: ReportParams): Promise<string | null> {
  const isMember = (await currentRole(deps.authDb, envelope)) !== null;
  if (isMember && !isLowerPlan((await readPlan(query, envelope.orgId)).plan, plan ?? "free")) return null;
  const reason = isMember ? PLAN_ENDED_REASON : "The person who started this report is no longer a member of this company, so it was stopped before it was finished.";
  if (await moveReport(query, envelope.orgId, reportId, ["queued", "running"], "refused", { reason })) {
    await writeAudit(query, envelope.orgId, jobEntry(envelope, "report", "refused", isMember ? "plan_ended" : "not_a_member"));
  }
  return reason;
}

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
      const stopped = await stopIfNotAllowed(query, deps, params);
      if (stopped) return { status: "refused" as const, reason: stopped };
      await moveReport(query, envelope.orgId, reportId, ["queued"], "running", { currentStep: "check starter" });
      return { status: "running" as const };
    },
    { write: true },
  );
}

// What "apply confirmation" decided: nothing yet (keep waiting), carry on
// (no outcome), or the task is over.
type Confirmation = { decided: boolean; outcome?: ReportOutcome };
const MAX_CONFIRMATION_ROUNDS = 5;

export async function askToConfirmStep(deps: StepDeps, params: ReportParams): Promise<{ orders: number; refused?: string }> {
  const { orgId } = params.envelope;
  const { fromMonth, toMonth } = params.task ?? { fromMonth: "", toMonth: "" };
  const tenant = await routedTenant(deps.authDb, orgId);
  return deps.database.forTenant(
    tenant,
    async (query) => {
      const refused = await stopIfNotAllowed(query, deps, params);
      if (refused) return { orders: 0, refused };
      const orders = await countOrders(query, orgId, fromMonth, toMonth);
      await askToConfirm(query, orgId, params.reportId, orders);
      return { orders };
    },
    { write: true },
  );
}

// Runs each time the waiting task wakes up: an answer, a "recheck" from
// remove_member, or the timeout (payload null). Authority at run time comes
// first: up to a day has passed since the task began, so the starter's
// membership is read again now, whatever woke the run and whatever it says.
export async function applyConfirmationStep(deps: StepDeps, params: ReportParams, payload: unknown, round: number): Promise<Confirmation> {
  const { envelope, reportId } = params;
  const role = await currentRole(deps.authDb, envelope);
  const tenant = await routedTenant(deps.authDb, envelope.orgId);
  const event = confirmationPayloadSchema.safeParse(payload);
  // tasks/update only lets the starter answer; this repeats the check on what
  // arrived, so an event sent any other way can't answer for them.
  const answer = event.success && event.data.kind === "answer" && event.data.userId === envelope.userId ? event.data : null;

  let reason: string | null = null;
  if (role === null) reason = "The person who started this report is no longer a member of this company, so it was cancelled before it was built.";
  else if (payload === null) reason = `Nobody confirmed this large report within ${CONFIRMATION_TIMEOUT}, so it was cancelled. Start it again to be asked again.`;
  else if (answer && !answer.accepted) reason = "The person who started this report chose not to build it, so it was cancelled.";
  else if (!answer && round >= MAX_CONFIRMATION_ROUNDS) reason = "This large report was never confirmed, so it was cancelled. Start it again to be asked again.";
  if (reason === null && !answer) return { decided: false };

  return deps.database.forTenant(
    tenant,
    async (query) => {
      if (reason !== null) await cancelTask(query, envelope.orgId, reportId, reason);
      else await acceptSize(query, envelope.orgId, reportId);
      // Read back rather than assumed: a repeat of this step, or a cancel
      // that arrived first, must end the run with what is really stored.
      const record = await readReport(query, envelope.orgId, reportId);
      if (record?.status === "running") return { decided: true };
      return { decided: true, outcome: { status: record?.status ?? ("unknown" as const), ...(record?.reason ? { reason: record.reason } : {}) } };
    },
    { write: true },
  );
}

export async function readMonthStep(deps: StepDeps, params: ReportParams, month: string): Promise<MonthTotals | { refused: string }> {
  const { orgId } = params.envelope;
  const tenant = await routedTenant(deps.authDb, orgId);
  return deps.database.forTenant(
    tenant,
    async (query) => {
      const refused = await stopIfNotAllowed(query, deps, params);
      if (refused) return { refused };
      await setCurrentStep(query, orgId, params.reportId, `read month ${month}`);
      return readMonth(query, orgId, month);
    },
    { write: true },
  );
}

export async function saveReportStep(deps: StepDeps, params: ReportParams, months: MonthTotals[]): Promise<{ saved: boolean; revenue: string; orders: number; refused?: string }> {
  const { orgId } = params.envelope;
  const report = combineMonths(params.year, months);
  const tenant = await routedTenant(deps.authDb, orgId);
  const { saved, refused } = await deps.database.forTenant(
    tenant,
    async (query) => {
      const refused = await stopIfNotAllowed(query, deps, params);
      if (refused) return { saved: false, refused };
      return { saved: await saveReport(query, orgId, params.reportId, report), refused: undefined };
    },
    { write: true },
  );
  // A small result: the report itself lives in Neon, not in the engine.
  return { saved, revenue: money(report.revenue_cents), orders: report.orders, ...(refused ? { refused } : {}) };
}

export async function publishStep(deps: StepDeps, params: ReportParams, payload: unknown): Promise<ReportOutcome> {
  const { envelope, reportId } = params;
  const tenant = await routedTenant(deps.authDb, envelope.orgId);
  const approval = approvalPayloadSchema.safeParse(payload);
  const approver = approval.success ? approval.data.approverUserId : undefined;

  return deps.database.forTenant(
    tenant,
    async (query) => {
      // The report is locked first, so nothing is left to wait for between
      // the check below and the publishing.
      const current = await readReport(query, envelope.orgId, reportId, true);
      if (current?.status === "awaiting_approval") {
        const refusal = await whyNotPublish(deps, envelope, approver);
        if (refusal) {
          await moveReport(query, envelope.orgId, reportId, ["awaiting_approval"], "refused", { reason: refusal.reason, ...(approver ? { approvedBy: approver } : {}) });
          // In the approver's name: theirs is the action that didn't happen.
          await writeAudit(query, envelope.orgId, jobEntry({ ...envelope, userId: approver ?? envelope.userId }, "report", "refused", refusal.detail));
          return { status: "refused" as const, reason: refusal.reason };
        }
        await moveReport(query, envelope.orgId, reportId, ["awaiting_approval"], "published", { approvedBy: approver });
        await writeAudit(query, envelope.orgId, jobEntry({ ...envelope, userId: approver ?? envelope.userId }, "report", "ok"));
        return { status: "published" as const };
      }
      // A repeat of this step after it committed. Report what the first try
      // decided.
      return { status: current?.status ?? ("unknown" as const), ...(current?.reason ? { reason: current.reason } : {}) };
    },
    { write: true },
  );
}

// Authority at run time: BOTH people's roles, read again right before the
// consequential action. The approval may be days old, and either person may
// have been demoted or removed since. Null: go ahead.
async function whyNotPublish(deps: StepDeps, envelope: ReportParams["envelope"], approver: string | undefined): Promise<{ reason: string; detail?: "not_a_member" | "not_an_admin" } | null> {
  if (approver === undefined) {
    return { reason: "The approval could not be read, so the report was not published. Ask an owner or admin to approve it again with a new report." };
  }
  const approverRole = await currentRole(deps.authDb, { orgId: envelope.orgId, userId: approver });
  if (approverRole === null) {
    return {
      reason: "The person who approved this report is no longer a member of this company, so it was not published. Start a new report and have a current owner or admin approve it.",
      detail: "not_a_member",
    };
  }
  if (!(APPROVER_ROLES as readonly string[]).includes(approverRole)) {
    return {
      reason: `The person who approved this report is no longer an owner or admin of this company (now ${approverRole}), so it was not published. Start a new report and have a current owner or admin approve it.`,
      detail: "not_an_admin",
    };
  }
  if ((await currentRole(deps.authDb, envelope)) === null) {
    return { reason: "The person who started this report is no longer a member of this company, so it was not published.", detail: "not_a_member" };
  }
  return null;
}

async function finish(deps: StepDeps, params: ReportParams, status: "expired" | "failed", reason: string): Promise<boolean> {
  const { orgId } = params.envelope;
  const tenant = await routedTenant(deps.authDb, orgId);
  return deps.database.forTenant(tenant, (query) => moveReport(query, orgId, params.reportId, ["queued", "running", "awaiting_approval"], status, { reason }), {
    write: true,
  });
}
