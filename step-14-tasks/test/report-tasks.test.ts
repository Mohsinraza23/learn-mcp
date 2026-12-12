import { env } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, describe, expect, it } from "vitest";
import { TASKS_EXTENSION } from "../src/tasks/protocol";
import { connectNewUser, connectToCompany, mcpRequest } from "./helpers";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// Sales reports as MCP tasks (step 14): generate_sales_report and tasks/get,
// tasks/update and tasks/cancel, through the whole Worker with real tokens,
// real Workflow runs in the local engine and a real Neon test database.
//
// Each test gets a fresh company, a copy of Harbor Street Supplies, whose sales
// are all in 2026. LARGE covers 19 months, so it asks for a confirmation first.

type User = Awaited<ReturnType<typeof connectNewUser>>;
type Answer = { status: number; result?: Record<string, any>; error?: { code: number; message: string; data?: unknown } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- results vary by method

const LONG = 120_000;
const YEAR_2026 = { from_month: "2026-01", to_month: "2026-12" };
const LARGE = { from_month: "2025-06", to_month: "2026-12" };
const WITH_TASKS = { elicitation: { form: {} }, extensions: { [TASKS_EXTENSION]: {} } };
const TASKS_NO_FORMS = { extensions: { [TASKS_EXTENSION]: {} } };
const MEMBERSHIP_LOST = /no longer a member of this company/;

const owners: User[] = [];
async function newCompany(): Promise<User> {
  const owner = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", owner.orgId);
  owners.push(owner);
  return owner;
}
afterAll(async () => {
  for (const owner of owners) await deleteCompanyData(owner.orgId);
}, LONG);

async function colleague(owner: User, role: "admin" | "member"): Promise<User> {
  const person = await connectNewUser();
  await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), owner.orgId, person.userId, role, new Date().toISOString())
    .run();
  return { ...person, orgId: owner.orgId, accessToken: await connectToCompany(person.browser, owner.orgId) };
}
// Straight in D1, as if by a path that tells the run nothing.
const removeInD1 = (user: User) => env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(user.userId, user.orgId).run();

async function send(user: User, method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = WITH_TASKS): Promise<Answer> {
  const response = await mcpRequest(user.accessToken, method, params, false, {}, capabilities);
  const body = (await response.json().catch(() => ({}))) as Omit<Answer, "status">;
  return { status: response.status, result: body.result, error: body.error };
}
const callTool = (user: User, name: string, args: Record<string, unknown>, capabilities?: Record<string, unknown>) =>
  send(user, "tools/call", { name, arguments: args }, capabilities);
const getTask = (user: User, taskId: string) => send(user, "tasks/get", { taskId });
const cancelTask = (user: User, taskId: string) => send(user, "tasks/cancel", { taskId });
const answerTask = (user: User, taskId: string, confirm: boolean) =>
  send(user, "tasks/update", { taskId, inputResponses: { confirm_size: { action: "accept", content: { confirm } } } });

async function startTask(introspector: WorkflowIntrospector, user: User, period = YEAR_2026) {
  const { result, error } = await callTool(user, "generate_sales_report", period);
  expect(error).toBeUndefined();
  expect(result?.resultType, JSON.stringify(result)).toBe("task");
  const instance = (await introspector.get()).at(-1);
  if (!instance) throw new Error("generate_sales_report created no Workflow instance");
  return { task: result as Record<string, unknown>, taskId: result?.taskId as string, instance };
}

// Polls tasks/get, as a client does, until the task has this status.
async function until(user: User, taskId: string, status: string): Promise<Record<string, any>> {
  // eslint-disable-line @typescript-eslint/no-explicit-any -- see Answer
  let last: Answer | undefined;
  for (let i = 0; i < 80; i++) {
    last = await getTask(user, taskId);
    if (last.result?.status === status) return last.result;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`The task never became ${status}; last answer: ${JSON.stringify(last)}`);
}

const row = async (orgId: string, taskId: string) =>
  (
    await ownerRows<{ status: string; reason: string | null; built: boolean; step: string | null; input_state: string; cancelled: boolean }>(
      `SELECT r.status, r.reason, r.report IS NOT NULL AS built, r.current_step AS step, t.input_state, t.cancelled_at IS NOT NULL AS cancelled
         FROM sales_reports AS r JOIN report_tasks AS t ON t.org_id = r.org_id AND t.task_id = r.report_id
        WHERE r.org_id = $1 AND r.report_id = $2`,
      [orgId, taskId],
    )
  )[0];

const terminate = (taskId: string) =>
  env.SALES_REPORT.get(taskId)
    .then((instance) => instance.terminate())
    .catch(() => {});

// Runs a test with Workflow introspection, and ends the runs it left waiting.
async function withRuns(work: (introspector: WorkflowIntrospector, started: (taskId: string) => void) => Promise<void>): Promise<void> {
  const introspector = await introspectWorkflow(env.SALES_REPORT);
  const taskIds: string[] = [];
  try {
    await work(introspector, (taskId) => taskIds.push(taskId));
  } finally {
    await introspector.dispose();
    for (const taskId of taskIds) await terminate(taskId);
  }
}

// ---- The task's life -----------------------------------------------------------------

describe("a report as a task", () => {
  it("is advertised in server/discover", async () => {
    const { result } = await send(await connectNewUser(), "server/discover", {});
    expect(result?.capabilities.extensions).toHaveProperty([TASKS_EXTENSION]);
  });

  it("returns a handle at once, then the saved report as the task's result, and stays completed after approval", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const { task, taskId, instance } = await startTask(introspector, owner);
      started(taskId);
      expect(task).toMatchObject({ status: "working", ttlMs: null, pollIntervalMs: expect.any(Number), createdAt: expect.any(String), lastUpdatedAt: expect.any(String) });
      for (const only of ["result", "error", "inputRequests", "structuredContent"]) expect(task).not.toHaveProperty(only);
      // The task ID is the report ID and the Workflow instance ID.
      expect((await env.SALES_REPORT.get(taskId)).id).toBe(taskId);

      const done = await until(owner, taskId, "completed");
      expect(done).toMatchObject({ resultType: "complete", taskId });
      expect(done.result).toMatchObject({ isError: false, structuredContent: { report_id: taskId, ...YEAR_2026, report_status: "awaiting_approval" } });
      expect(done.result.structuredContent.summary.orders).toBeGreaterThan(0);
      expect(done.result.structuredContent.summary.by_month).toHaveLength(12);

      // The step 13 tools work on the same report.
      const status = await callTool(owner, "get_report_status", { report_id: taskId });
      expect(status.result?.structuredContent).toMatchObject({ status: "awaiting_approval", ...YEAR_2026, progress: { done: 12, total: 12 } });
      expect(status.result?.structuredContent.summary).toEqual(done.result.structuredContent.summary);
      await callTool(owner, "approve_report", { report_id: taskId });
      await instance.waitForStatus("complete");
      expect((await getTask(owner, taskId)).result).toMatchObject({ status: "completed", result: { structuredContent: { report_status: "published" } } });

      // Cancelling a finished task is acknowledged and changes nothing.
      expect((await cancelTask(owner, taskId)).error).toBeUndefined();
      expect(await row(owner.orgId, taskId)).toMatchObject({ status: "published", cancelled: false, built: true });
    }), LONG);

  it("reports the month being read, and gives the same task back for a repeated call", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      // March fails once, so the run waits 5 seconds in the middle of the year.
      await introspector.modifyAll((m) => m.mockStepError({ name: "read month 2026-03" }, new Error("Connection terminated unexpectedly"), 1));
      const { taskId, instance } = await startTask(introspector, owner);
      started(taskId);
      await instance.waitForStepResult({ name: "read month 2026-02" });
      const { result } = await getTask(owner, taskId);
      expect(result).toMatchObject({ status: "working", statusMessage: "Reading 2026-02 (month 2 of 12)." });

      const again = await callTool(owner, "generate_sales_report", YEAR_2026);
      expect(again.result).toMatchObject({ resultType: "task", taskId });
      expect(await introspector.get()).toHaveLength(1);
    }), LONG);

  it("fails, with a JSON-RPC error and no internals, when a step fails after its retries", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "read month 2026-03" }, new Error("secret-host.example refused the connection"));
      });
      const { taskId } = await startTask(introspector, owner);
      started(taskId);
      const failed = await until(owner, taskId, "failed");
      expect(failed.error).toMatchObject({ code: -32603, message: expect.any(String) });
      expect(failed).not.toHaveProperty("result");
      expect(JSON.stringify(failed)).not.toContain("secret-host");
    }), LONG);
});

// ---- Clients without the extension ------------------------------------------------------

describe("clients without Tasks", () => {
  it("never get a task: an ordinary answer to follow with get_report_status, and -32021 from tasks/*", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const { result } = await callTool(owner, "generate_sales_report", YEAR_2026, {});
      expect(result?.resultType).not.toBe("task");
      expect(result?.isError).toBeFalsy();
      const reportId = result?.structuredContent.report_id as string;
      started(reportId);
      expect(result?.content[0].text).toContain("get_report_status");

      for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
        const refused = await send(owner, method, { taskId: reportId, inputResponses: {} }, {});
        expect(refused.error, method).toMatchObject({ code: -32021, data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } } });
      }
      const instance = (await introspector.get())[0];
      await instance?.waitForStepResult({ name: "save report" });
      const status = await callTool(owner, "get_report_status", { report_id: reportId }, {});
      expect(status.result?.structuredContent).toMatchObject({ status: "awaiting_approval", started_by_you: true });
    }), LONG);

  it.each([
    ["no Tasks and no forms", {}],
    ["Tasks but no forms", TASKS_NO_FORMS],
  ])("with %s, a large report is started only by a second call that confirms it", (_name, capabilities) =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const first = await callTool(owner, "generate_sales_report", LARGE, capabilities);
      expect(first.result?.isError).toBe(true);
      expect(first.result?.content[0].text).toMatch(/Nothing was started yet.*19 months.*order\(s\).*confirm_large/);
      expect(await introspector.get()).toHaveLength(0);

      const second = await callTool(owner, "generate_sales_report", { ...LARGE, confirm_large: true }, capabilities);
      expect(second.result?.isError).toBeFalsy();
      const taskId = (second.result?.taskId ?? second.result?.structuredContent.report_id) as string;
      started(taskId);
      await (await introspector.get())[0]?.waitForStepResult({ name: "save report" });
      expect(await row(owner.orgId, taskId)).toMatchObject({ built: true, input_state: "none" });
    }), LONG);

  it("refuses a period that is backwards, too long or badly written, and starts nothing", () =>
    withRuns(async (introspector) => {
      const user = await connectNewUser();
      for (const [args, message] of [
        [{ from_month: "2026-05", to_month: "2026-01" }, /must not be after/],
        [{ from_month: "2023-01", to_month: "2026-01" }, /at most 24/],
        [{ from_month: "2026-13", to_month: "2026-13" }, /YYYY-MM/],
        [{ from_month: "2099-01", to_month: "2099-02" }, /after this year/],
      ] as const) {
        const { result } = await callTool(user, "generate_sales_report", args);
        expect(result?.isError).toBe(true);
        expect(result?.content[0].text).toMatch(message);
      }
      expect(await introspector.get()).toHaveLength(0);
    }), LONG);
});

// ---- The size confirmation ---------------------------------------------------------------

describe("a report of more than a year asks first", () => {
  it("states the size, ignores what it didn't ask, and builds once the starter accepts", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const { taskId, instance } = await startTask(introspector, owner, LARGE);
      started(taskId);
      const waiting = await until(owner, taskId, "input_required");
      const [orders] = await ownerRows<{ n: number }>("SELECT count(*)::int AS n FROM sales WHERE org_id = $1", [owner.orgId]);
      const question = waiting.inputRequests.confirm_size;
      expect(question).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { type: "object", required: ["confirm"] } } });
      expect(question.params.message).toContain(`19 months (2025-06 to 2026-12) and ${orders?.n} order(s)`);

      // An unknown key is acknowledged and ignored; a malformed answer is not.
      const unknown = await send(owner, "tasks/update", { taskId, inputResponses: { something_else: { action: "accept", content: { confirm: true } } } });
      expect(unknown.error).toBeUndefined();
      const malformed = await send(owner, "tasks/update", { taskId, inputResponses: { confirm_size: { action: "accept", content: { confirm: "yes" } } } });
      expect(malformed.error?.code).toBe(-32602);
      expect((await getTask(owner, taskId)).result?.status).toBe("input_required");

      expect((await answerTask(owner, taskId, true)).error).toBeUndefined();
      await instance.waitForStepResult({ name: "save report" });
      const done = await until(owner, taskId, "completed");
      expect(done.result.structuredContent.summary.by_month).toHaveLength(19);
      expect(done.result.structuredContent.summary.orders).toBe(orders?.n);

      // A second, different answer comes too late to change anything.
      expect((await answerTask(owner, taskId, false)).error).toBeUndefined();
      expect((await getTask(owner, taskId)).result?.status).toBe("completed");
    }), LONG);

  it.each([
    ["confirm: false", { action: "accept", content: { confirm: false } }],
    ["decline", { action: "decline" }],
  ])("cancels the task when the answer is %s, and frees the year", (_name, answer) =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const { taskId, instance } = await startTask(introspector, owner, LARGE);
      started(taskId);
      await until(owner, taskId, "input_required");
      await send(owner, "tasks/update", { taskId, inputResponses: { confirm_size: answer } });
      await instance.waitForStatus("complete");
      expect(await until(owner, taskId, "cancelled")).toMatchObject({ statusMessage: expect.stringMatching(/chose not to build it/) });
      expect(await row(owner.orgId, taskId)).toMatchObject({ built: false, cancelled: true, input_state: "closed" });

      const next = await startTask(introspector, owner, YEAR_2026);
      started(next.taskId);
      expect(next.taskId).not.toBe(taskId);
    }), LONG);

  it("cancels the task when nobody answers in time", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      await introspector.modifyAll((m) => m.forceEventTimeout({ name: "wait for confirmation" }));
      const { taskId, instance } = await startTask(introspector, owner, LARGE);
      started(taskId);
      await instance.waitForStatus("complete");
      expect((await getTask(owner, taskId)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/within 24 hours/) });
    }), LONG);
});

// ---- The starter is removed while the task waits --------------------------------------------
//
// Up to a day passes while a task is input_required, and the person may lose
// their place in the company meanwhile. Whatever wakes the run, it must re-read
// the membership, stop, say why, and have read no sales.

describe("the starter is removed while the task waits in input_required", () => {
  async function expectStopped(owner: User, taskId: string): Promise<void> {
    // The owner, who may see every task of the company, is told the reason.
    expect((await getTask(owner, taskId)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(MEMBERSHIP_LOST) });
    const after = await row(owner.orgId, taskId);
    expect(after).toMatchObject({ status: "refused", built: false, cancelled: true, input_state: "closed" });
    expect(after?.reason).toMatch(MEMBERSHIP_LOST);
  }

  it("removed by remove_member before answering: the run is woken and cancels itself, and their late answer gets a 403", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const starter = await colleague(owner, "member");
      const { taskId, instance } = await startTask(introspector, starter, LARGE);
      started(taskId);
      await until(starter, taskId, "input_required");

      const removed = await callTool(owner, "remove_member", { email: starter.email });
      expect(removed.result?.isError, removed.result?.content[0].text).toBeFalsy();
      expect((await answerTask(starter, taskId, true)).status).toBe(403);
      expect((await getTask(starter, taskId)).status).toBe(403);

      // No time limit was forced: only remove_member's wake-up ends the wait.
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "refused", reason: expect.stringMatching(MEMBERSHIP_LOST) });
      await expectStopped(owner, taskId);
    }), LONG);

  it("answered yes, then removed before the run acts on it: the yes no longer counts", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const starter = await colleague(owner, "member");
      // The first try at applying the answer fails, so the real one runs 5
      // seconds later: the removal lands between the answer and its effect.
      await introspector.modifyAll((m) => m.mockStepError({ name: "apply confirmation" }, new Error("Connection terminated unexpectedly"), 1));
      const { taskId, instance } = await startTask(introspector, starter, LARGE);
      started(taskId);
      await until(starter, taskId, "input_required");
      expect((await answerTask(starter, taskId, true)).error).toBeUndefined();
      await removeInD1(starter);

      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "refused", reason: expect.stringMatching(MEMBERSHIP_LOST) });
      await expectStopped(owner, taskId);
    }), LONG);

  it("removed with nothing to wake the run: the time limit does, and the reason is still the lost membership", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const starter = await colleague(owner, "member");
      await introspector.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait for confirmation" });
        await m.mockStepError({ name: "apply confirmation" }, new Error("Connection terminated unexpectedly"), 1);
      });
      const { taskId, instance } = await startTask(introspector, starter, LARGE);
      started(taskId);
      await until(starter, taskId, "input_required");
      await removeInD1(starter);

      await instance.waitForStatus("complete");
      await expectStopped(owner, taskId);
    }), LONG);
});

// ---- Cancelling ----------------------------------------------------------------------------

describe("tasks/cancel", () => {
  it("terminates the Workflow run while it is reading, and no report is saved", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      await introspector.modifyAll((m) => m.mockStepError({ name: "read month 2026-03" }, new Error("Connection terminated unexpectedly"), 1));
      const { taskId, instance } = await startTask(introspector, owner);
      started(taskId);
      await instance.waitForStepResult({ name: "read month 2026-02" });

      expect((await cancelTask(owner, taskId)).error).toBeUndefined();
      await instance.waitForStatus("terminated");
      expect((await getTask(owner, taskId)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/Cancelled by the person who started it/) });
      expect(await row(owner.orgId, taskId)).toMatchObject({ status: "refused", cancelled: true, built: false });
      // Again: acknowledged, and still cancelled for the same reason.
      expect((await cancelTask(owner, taskId)).error).toBeUndefined();
      expect((await getTask(owner, taskId)).result?.status).toBe("cancelled");
      const fallback = await callTool(owner, "get_report_status", { report_id: taskId });
      expect(fallback.result?.structuredContent).toMatchObject({ status: "refused", finished: true, reason: expect.stringMatching(/Cancelled/) });
    }), LONG);

  it("lets an admin cancel a colleague's waiting task, but not answer its question", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const starter = await colleague(owner, "member");
      const { taskId, instance } = await startTask(introspector, starter, LARGE);
      started(taskId);
      await until(owner, taskId, "input_required");
      expect((await answerTask(owner, taskId, true)).error).toMatchObject({ code: -32602, message: expect.stringMatching(/Only the person who started/) });
      expect((await getTask(owner, taskId)).result?.status).toBe("input_required");

      expect((await cancelTask(owner, taskId)).error).toBeUndefined();
      await instance.waitForStatus("terminated");
      expect((await getTask(starter, taskId)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/an owner or admin/) });
    }), LONG);
});

// ---- Tenant isolation ------------------------------------------------------------------------

describe("a task ID that isn't yours", () => {
  it("is refused on get, update and cancel exactly like one that doesn't exist, for another company and for a colleague", () =>
    withRuns(async (introspector, started) => {
      const a = await newCompany();
      const b = await newCompany();
      const member = await colleague(a, "member");
      const { taskId, instance } = await startTask(introspector, a, LARGE);
      started(taskId);
      await until(a, taskId, "input_required");

      for (const [who, user] of [
        ["company B's owner", b],
        ["a member of A who didn't start it", member],
      ] as const) {
        for (const act of [getTask, cancelTask, (u: User, id: string) => answerTask(u, id, true)]) {
          const theirs = await act(user, taskId);
          expect(theirs.error, who).toMatchObject({ code: -32602 });
          expect(theirs.result, who).toBeUndefined();
          for (const missing of [crypto.randomUUID(), "not-a-uuid"]) expect((await act(user, missing)).error, who).toEqual(theirs.error);
          expect(JSON.stringify(theirs), who).not.toContain(a.orgId);
        }
      }

      // Nothing they sent reached the run: A's task still waits, and A's own
      // answer is the one that builds it.
      expect(await row(a.orgId, taskId)).toMatchObject({ status: "running", input_state: "waiting", cancelled: false });
      await answerTask(a, taskId, true);
      await instance.waitForStepResult({ name: "save report" });
      expect((await until(a, taskId, "completed")).result.structuredContent.report_id).toBe(taskId);
      expect((await getTask(b, taskId)).error?.code).toBe(-32602);
    }), LONG);

  it("a report started by start_sales_report is not a task", () =>
    withRuns(async (_introspector, started) => {
      const owner = await newCompany();
      const { result } = await callTool(owner, "start_sales_report", { year: 2026 });
      const reportId = result?.structuredContent.report_id as string;
      started(reportId);
      expect((await getTask(owner, reportId)).error?.code).toBe(-32602);
    }), LONG);

  it("an event that claims to answer for the starter, but names someone else, is not an answer", () =>
    withRuns(async (introspector, started) => {
      const owner = await newCompany();
      const { taskId, instance } = await startTask(introspector, owner, LARGE);
      started(taskId);
      await until(owner, taskId, "input_required");
      const run = await env.SALES_REPORT.get(taskId);
      await run.sendEvent({ type: "report-confirmation", payload: { kind: "answer", userId: "someone-else", accepted: true, requestId: "forged" } });
      expect(await instance.waitForStepResult({ name: "apply confirmation" })).toMatchObject({ decided: false });
      expect((await getTask(owner, taskId)).result?.status).toBe("input_required");

      // It kept waiting, so the starter's own answer still works.
      await answerTask(owner, taskId, true);
      await instance.waitForStepResult({ name: "save report" });
      expect(await row(owner.orgId, taskId)).toMatchObject({ built: true, input_state: "accepted" });
    }), LONG);
});
