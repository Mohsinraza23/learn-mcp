import { ProtocolError, ProtocolErrorCode, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { confirmationToken } from "../confirm";
import { describeError } from "../db";
import { recoverable, toolError, TRY_AGAIN } from "../errors";
import { scopeFor } from "../scopes";
import { markUntrusted } from "../untrusted";
import { rateLimited, RATE_LIMIT_NOTE } from "../rate-limit";
import { registerTaskMethods, supportsForms, supportsTasks, taskNotFound, type DetailedTask, type Task } from "../tasks/protocol";
import { isAdmin, tenantEnvelope } from "../tenant";
import type { ToolDeps } from "../tools";
import { askAboutShare } from "./share";
import { CONFIRM_OVER_MONTHS, CONFIRMATION_TIMEOUT, MAX_MONTHS, monthsBetween, progressOf, type SalesReport } from "./report";
import { cancelTask, countOrders, createReport, createTask, moveReport, readReport, ReportAlreadyOpenError, tasksWaitingFor, type ReportRecord } from "./store";
import { summarize } from "./summary";

// Sales reports as MCP tasks (step 14). generate_sales_report starts the same
// Workflow start_sales_report does; what is new is how a client follows it:
//
//   task ID      = report_id = Workflow instance ID
//   tasks/get    reads the report's row in Neon (and asks the engine whether
//                the run crashed), so any copy of the Worker can answer
//   tasks/update sends the user's answer to the waiting run as an event
//   tasks/cancel marks the row, then terminates the Workflow instance
//
// The row decides, not the engine: the free plan forgets a finished run after
// 3 days, and the engine's "waiting" can't tell the size question from the
// approval. A task is COMPLETED once its report is saved. Publishing it to the
// company is a separate decision that may take days (approve_report), and a
// finished task never changes status again.

// The key of the one question a task asks. Keys are unique for a task's
// lifetime, and this one is asked at most once.
export const CONFIRM_KEY = "confirm_size";

type TaskRecord = ReportRecord & { from_month: string; to_month: string };
// False for a report started by start_sales_report: it has no task row.
const isTask = (record: ReportRecord | null): record is TaskRecord => record !== null && record.from_month !== null && record.to_month !== null;

// ---- A report as a task ------------------------------------------------------------

export function taskOf(record: TaskRecord): DetailedTask {
  const base = {
    taskId: record.report_id,
    createdAt: record.created_at,
    lastUpdatedAt: record.updated_at,
    // The report stays in Neon, so its task never expires.
    ttlMs: null,
    pollIntervalMs: 3000,
  };
  const period = `${record.from_month} to ${record.to_month}`;

  // First, and whatever became of the approval since: a built report is done.
  if (record.report) {
    return { ...base, status: "completed", statusMessage: `The report for ${period} is built.`, result: reportResult(record, record.report) };
  }
  if (record.status === "refused") {
    return { ...base, status: "cancelled", statusMessage: record.reason ?? "The report was cancelled." };
  }
  if (record.status !== "queued" && record.status !== "running") {
    const message = record.reason ?? "The report could not be built.";
    return { ...base, status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
  }
  if (record.input_state === "waiting") {
    const months = monthsBetween(record.from_month, record.to_month).length;
    const size = `${months} months (${period}) and ${record.order_count ?? 0} order(s)`;
    return {
      ...base,
      status: "input_required",
      statusMessage: `Waiting for you to confirm a large report: ${size}.`,
      inputRequests: {
        [CONFIRM_KEY]: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: `This sales report is large: it covers ${size}. Build it?`,
            requestedSchema: {
              type: "object",
              properties: { confirm: { type: "boolean", title: "Build this report", description: `Covers ${size}.` } },
              required: ["confirm"],
            },
          },
        },
      },
    };
  }
  const { done, total } = progressOf(record);
  const reading = record.current_step?.startsWith("read month ") ? record.current_step.slice("read month ".length) : null;
  return {
    ...base,
    status: "working",
    statusMessage: reading ? `Reading ${reading} (month ${done + 1} of ${total}).` : `Starting the report for ${period}.`,
  };
}

// The handle tools/call returns: the task, without what only tasks/get adds.
function handleOf(record: TaskRecord): Task & { resultType: "task" } {
  const { taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs } = taskOf(record);
  return { resultType: "task", taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs };
}

// The finished report, in the shape of an ordinary tools/call result.
function reportResult(record: TaskRecord, report: SalesReport): Record<string, unknown> {
  const summary = summarize(report);
  const approval = record.status === "awaiting_approval" ? "It is waiting for an owner or admin to approve it with approve_report." : `It is now ${record.status}.`;
  return markUntrusted("get_report_status", {
    content: [
      {
        type: "text",
        text: `Sales report ${record.report_id}, ${record.from_month} to ${record.to_month}: revenue ${summary.revenue} from ${summary.orders} order(s) and ${summary.units} unit(s); best month ${summary.best_month ?? "none"}. ${approval}`,
      },
    ],
    structuredContent: { report_id: record.report_id, from_month: record.from_month, to_month: record.to_month, report_status: record.status, summary },
    isError: false,
  });
}

// ---- generate_sales_report -----------------------------------------------------------

const month = (name: string, what: string) => {
  const error = `${name} must be a month as YYYY-MM, such as 2026-03.`;
  return z.string({ error }).regex(/^20\d{2}-(0[1-9]|1[0-2])$/, error).describe(what);
};

const generateInput = z.strictObject(
  {
    from_month: month("from_month", "The first month to report on, as YYYY-MM, e.g. 2026-01."),
    to_month: month("to_month", `The last month to report on, included, as YYYY-MM, e.g. 2026-12. At most ${MAX_MONTHS} months in all.`),
    confirm_large: z
      .boolean()
      .optional()
      .describe(
        `Leave out on the first call. Set to true only after this tool said a report of more than ${CONFIRM_OVER_MONTHS} months needs confirming AND the user said yes to it in the chat.`,
      ),
    confirmation_token: confirmationToken,
  },
  {
    error: (issue: { code: string; keys?: string[] }) =>
      issue.code === "unrecognized_keys"
        ? `Unknown argument(s): ${(issue.keys ?? []).join(", ")}. generate_sales_report takes from_month, to_month, confirm_large and confirmation_token, and always acts on the company you connected to.`
        : undefined,
  },
);
type GenerateInput = z.infer<typeof generateInput>;

// The form's answer, as tasks/update carries it.
const elicitAnswer = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept"), content: z.object({ confirm: z.boolean() }) }),
  z.object({ action: z.literal("decline") }),
  z.object({ action: z.literal("cancel") }),
]);

export function registerReportTasks(server: McpServer, { tenant, call, confirm, database, userState, reportRuns }: ToolDeps): void {
  const generate = (ctx: ServerContext) => async ({ from_month, to_month, confirm_large, confirmation_token }: GenerateInput) => {
    const months = monthsBetween(from_month, to_month).length;
    if (months === 0) return toolError("from_month must not be after to_month. Swap them, or ask the user which months they mean.");
    if (months > MAX_MONTHS) {
      return toolError(`That is ${months} months, and one report covers at most ${MAX_MONTHS}. Ask for a shorter period, or for one report per year.`);
    }
    const year = Number(to_month.slice(0, 4));
    if (year > new Date().getUTCFullYear()) return toolError("to_month can't be after this year.");

    // A task can ask through the client's own form. A client without tasks or
    // forms confirms with a second call instead, after asking in the chat.
    const asTask = supportsTasks(ctx);
    const large = months > CONFIRM_OVER_MONTHS;
    // A large share of the month's plan (step 20) is asked about before anything
    // starts, with the report's size, so the task doesn't ask a second time.
    const { refusal, warning } = await call.billing.quote("report_months", months);
    if (refusal) {
      call.note("plan_limit");
      return toolError(refusal);
    }
    const askInTask = large && warning === null && asTask && supportsForms(ctx);
    if (large && warning === null && !askInTask && confirm_large !== true) {
      const orders = await database.forTenant(tenant, (query) => countOrders(query, tenant.orgId, from_month, to_month));
      return toolError(
        `Nothing was started yet: this report is large (${months} months, ${from_month} to ${to_month}, ${orders} order(s)). Tell the user its size and ask whether to build it. Only if they say yes, call generate_sales_report again with the same months and confirm_large set to true.`,
      );
    }

    const stop = await askAboutShare({ call, confirm }, ctx, {
      tool: "generate_sales_report",
      args: { from_month, to_month, confirm_large, confirmation_token },
      months,
      what: `a sales report for ${from_month} to ${to_month}`,
    });
    if (stop) return stop;

    const reportId = crypto.randomUUID();
    let record: ReportRecord | null;
    try {
      // Both rows in one transaction, committed before the handle is returned:
      // tasks/get must find the task as soon as the client knows its ID.
      record = await database.forTenant(
        tenant,
        async (query) => {
          await createReport(query, tenant.orgId, { reportId, startedBy: tenant.userId, year });
          await createTask(query, tenant.orgId, reportId, { fromMonth: from_month, toMonth: to_month });
          return readReport(query, tenant.orgId, reportId);
        },
        { write: true },
      );
    } catch (error) {
      await call.billing.giveBack("report_months", months);
      if (!(error instanceof ReportAlreadyOpenError)) throw error;
      const open = error.existing;
      // The same person asking for the same months again, for instance a
      // client retrying a call whose answer got lost: the same task back.
      if (asTask && isTask(open) && open.started_by === tenant.userId && open.from_month === from_month && open.to_month === to_month) {
        return handleOf(open);
      }
      return toolError(
        `A report ending in ${open.year} is already in progress in this company (report ${open.report_id}, ${open.status}), and only one per year can be, so no new one was started. Follow it with get_report_status. If it is awaiting_approval, an owner or admin can finish it with approve_report.`,
      );
    }
    if (!isTask(record)) throw new Error("The task's rows were not written.");

    try {
      await reportRuns.start(reportId, {
        v: 1,
        envelope: tenantEnvelope(tenant),
        reportId,
        year,
        plan: (await call.billing.plan()).plan,
        task: { fromMonth: from_month, toMonth: to_month, confirm: askInTask },
      });
    } catch (error) {
      console.error({ event: "report_start_failed", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, reportId, error: describeError(error) });
      await database.forTenant(
        tenant,
        (query) => moveReport(query, tenant.orgId, reportId, ["queued"], "failed", { reason: "The report's background job could not be started. Start the report again." }),
        { write: true },
      );
      await call.billing.giveBack("report_months", months);
      return toolError(`The report could not be started (report ${reportId} is marked failed). ${TRY_AGAIN}`);
    }

    if (asTask) return handleOf(record);
    // A client without the extension must never be sent a task: it gets an
    // ordinary answer, and follows the same run with the step 13 tool.
    return {
      content: [
        {
          type: "text" as const,
          text: `Report ${reportId} for ${from_month} to ${to_month} started in the background. Call get_report_status with this report_id in a few seconds to follow it.`,
        },
      ],
      structuredContent: { report_id: reportId, status: "queued" },
    };
  };

  server.registerTool(
    "generate_sales_report",
    {
      scopeChallenge: scopeFor("generate_sales_report"),
      title: "Generate a sales report",
      description: `Builds a sales report for any period of up to ${MAX_MONTHS} whole months of the company this connection works in: revenue, orders and units by month, product and customer. It runs in the background as a task, and the finished report comes back as the task's result. If this client doesn't support tasks, it returns a report_id to follow with get_report_status instead. A report of more than ${CONFIRM_OVER_MONTHS} months asks the user to confirm its size first (they have ${CONFIRMATION_TIMEOUT}), and so does one that takes a large share of the month's plan. Any member may start one; only one report ending in the same year can be in progress. ${RATE_LIMIT_NOTE}`,
      inputSchema: generateInput,
      // No outputSchema, unlike every other tool: the SDK checks each answer
      // against it, and a task handle has no structuredContent to check.
      // No widget either: claude.ai doesn't offer tasks to a tool that has one,
      // so the TaskStatus widget belongs to get_report_status.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    // "as never": the SDK's callback type knows only the core result types, but
    // it passes an extension's resultType ("task") to the client unchanged.
    ((input: GenerateInput, ctx: ServerContext) =>
      recoverable<GenerateInput, unknown>(call, "generate_sales_report", TRY_AGAIN, rateLimited<GenerateInput, unknown>({ userState, call }, generate(ctx)))(input, ctx)) as never,
  );

  // ---- tasks/get, tasks/update, tasks/cancel -----------------------------------------

  // The ownership check in front of all three. The company is enforced by the
  // tenant router and row-level security; within the company, a task belongs
  // to whoever started it, and owners and admins may manage it. Anyone else
  // gets exactly what they'd get for an ID that doesn't exist.
  async function ownTask(taskId: string): Promise<TaskRecord> {
    if (!z.uuid().safeParse(taskId).success) throw taskNotFound();
    const record = await database.forTenant(tenant, (query) => readReport(query, tenant.orgId, taskId));
    if (!isTask(record) || (record.started_by !== tenant.userId && !isAdmin(tenant))) throw taskNotFound();
    return record;
  }

  registerTaskMethods(server, tenant, {
    async get(taskId) {
      const record = await ownTask(taskId);
      if (record.status !== "queued" && record.status !== "running") return taskOf(record);
      // A run that died without recording it (stopped from the dashboard, or
      // its last step failed too). Written down, not just reported, so the
      // task stays failed after the engine forgets the run.
      const engine = await reportRuns.status(taskId).catch(() => null);
      if (engine?.status !== "errored" && engine?.status !== "terminated") return taskOf(record);
      const latest = await database.forTenant(
        tenant,
        async (query) => {
          const reason = "The report's background job stopped before it finished. Start the report again.";
          await moveReport(query, tenant.orgId, taskId, ["queued", "running"], "failed", { reason });
          return readReport(query, tenant.orgId, taskId);
        },
        { write: true },
      );
      return taskOf(isTask(latest) ? latest : record);
    },

    async update(taskId, responses) {
      const record = await ownTask(taskId);
      // An admin may see and cancel a colleague's task, not answer for them.
      if (record.started_by !== tenant.userId) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this task can answer its question.");
      }
      // Anything that isn't the question being asked now (an unknown key, or a
      // second answer) is ignored and still acknowledged, as the spec asks.
      const response = responses[CONFIRM_KEY];
      if (response === undefined || taskOf(record).status !== "input_required") return;
      const answer = elicitAnswer.safeParse(response);
      if (!answer.success) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${CONFIRM_KEY} must be the form's answer, with "confirm" set to true or false.`);
      }
      // The run decides, not this handler: it re-reads the membership first.
      await reportRuns.confirm(taskId, {
        kind: "answer",
        userId: tenant.userId,
        accepted: answer.data.action === "accept" && answer.data.content.confirm,
        requestId: tenant.requestId,
      });
    },

    async cancel(taskId) {
      const record = await ownTask(taskId);
      const who = record.started_by === tenant.userId ? "the person who started it" : "an owner or admin";
      // The row first. Every later step moves it only FROM "running", so from
      // here on nothing can be saved, even if terminate() doesn't get through.
      const reason = `Cancelled by ${who} before it was built.`;
      const cancelled = await database.forTenant(tenant, (query) => cancelTask(query, tenant.orgId, taskId, reason), { write: true });
      // It had finished: acknowledged, and left as it is. One that was already
      // cancelled goes on, to stop a run that the first attempt missed.
      if (!cancelled && record.cancelled_at === null) return;
      await reportRuns.terminate(taskId).catch((error: unknown) => {
        // Usually because the run has already ended. Nothing is at risk: see above.
        console.warn({ event: "task_terminate_skipped", requestId: tenant.requestId, orgId: tenant.orgId, taskId, error: describeError(error) });
      });
    },
  });
}

// Called by remove_member once someone is out of the company. Best effort: the
// removal has happened, and a run that isn't woken still re-checks the
// membership itself when its wait times out.
export async function wakeWaitingTasks({ tenant, database, reportRuns }: Pick<ToolDeps, "tenant" | "database" | "reportRuns">, removedUserId: string): Promise<void> {
  try {
    const taskIds = await database.forTenant(tenant, (query) => tasksWaitingFor(query, tenant.orgId, removedUserId));
    for (const taskId of taskIds) await reportRuns.confirm(taskId, { kind: "recheck", requestId: tenant.requestId });
  } catch (error) {
    console.warn({ event: "task_wake_failed", requestId: tenant.requestId, orgId: tenant.orgId, error: describeError(error) });
  }
}
