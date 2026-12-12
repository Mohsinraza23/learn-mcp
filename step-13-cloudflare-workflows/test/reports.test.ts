import { env } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, describe, expect, it } from "vitest";
import { connectNewUser, connectToCompany, mcpRequest } from "./helpers";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// Year-end sales reports (step 13): the generate_sales_report Workflow and its
// three tools, against a real Neon test database, through the same tenant
// router and D1 membership table the deployed Worker uses. The runs are real
// Workflow instances in the local engine; introspectWorkflow() lets a test
// fail a step, skip retry delays or time out the approval wait.
//
// Each test gets a fresh company: a copy of Harbor Street Supplies, whose
// sales are all in 2026. Only one report per company and year may be open,
// so tests never share a company.

type User = Awaited<ReturnType<typeof connectNewUser>>;
type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- tool results vary by tool

const YEAR = 2026;
const LONG = 120_000;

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

// A second person in the owner's company, connected to it, with this role.
async function colleague(owner: User, role: "admin" | "member"): Promise<User> {
  const person = await connectNewUser();
  await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), owner.orgId, person.userId, role, new Date().toISOString())
    .run();
  return { ...person, orgId: owner.orgId, accessToken: await connectToCompany(person.browser, owner.orgId) };
}

const setRole = (user: User, role: string) =>
  env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind(role, user.userId, user.orgId).run();
const removeMember = (user: User) => env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(user.userId, user.orgId).run();

async function call(user: User, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const response = await mcpRequest(user.accessToken, "tools/call", { name, arguments: args });
  expect(response.status, name).toBe(200);
  const message = (await response.json()) as { result?: Result; error?: { message: string } };
  expect(message.error, name).toBeUndefined();
  return message.result as Result;
}

const reportRow = async (orgId: string, reportId: string) =>
  (
    await ownerRows<{ status: string; reason: string | null; approved_by: string | null; published_at: string | null; report: Record<string, unknown> | null }>(
      "SELECT status, reason, approved_by, published_at::text AS published_at, report FROM sales_reports WHERE org_id = $1 AND report_id = $2",
      [orgId, reportId],
    )
  )[0];

// What the year's numbers really are, straight from the tables as the owner.
async function expectedTotals(orgId: string, from = `${YEAR}-01-01`, to = `${YEAR + 1}-01-01`) {
  const [row] = await ownerRows<{ orders: number; cents: number }>(
    `SELECT count(DISTINCT s.sale_id)::int AS orders, coalesce(round(sum(l.quantity * l.unit_price) * 100), 0)::float8 AS cents
     FROM sales AS s JOIN sale_lines AS l ON l.org_id = s.org_id AND l.sale_id = s.sale_id
     WHERE s.org_id = $1 AND s.sale_date >= $2::date AND s.sale_date < $3::date`,
    [orgId, from, to],
  );
  return row ?? { orders: 0, cents: 0 };
}

// Starts a report with the tool and returns its ID and the introspected run.
async function startReport(introspector: WorkflowIntrospector, user: User) {
  const started = await call(user, "start_sales_report", { year: YEAR });
  expect(started.isError, started.content[0]?.text).toBeFalsy();
  const reportId = started.structuredContent?.report_id as string;
  const [instance] = await introspector.get();
  if (!instance) throw new Error("start_sales_report created no Workflow instance");
  return { reportId, instance };
}

// Ends a run the test left waiting, so the local engine holds nothing.
const terminate = (reportId: string) =>
  env.SALES_REPORT.get(reportId)
    .then((instance) => instance.terminate())
    .catch(() => {});

// ---- 1. The whole run --------------------------------------------------------------

describe("a report runs to the end", () => {
  it("builds the year month by month, waits for approval, and publishes once an owner approves", async () => {
    const owner = await newCompany();
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    try {
      const { reportId, instance } = await startReport(introspector, owner);
      await instance.waitForStepResult({ name: "save report" });

      // Built, and waiting: the summary matches the tables.
      const expected = await expectedTotals(owner.orgId);
      expect(expected.orders).toBeGreaterThan(0);
      const waiting = await call(owner, "get_report_status", { report_id: reportId });
      expect(waiting.isError, waiting.content[0]?.text).toBeFalsy();
      expect(waiting.structuredContent).toMatchObject({ status: "awaiting_approval", finished: false, current_step: "wait for approval", started_by_you: true });
      expect(waiting.structuredContent?.summary).toMatchObject({ orders: expected.orders, revenue: (expected.cents / 100).toFixed(2) });
      expect(waiting.structuredContent?.summary.by_month).toHaveLength(12);
      expect(waiting.structuredContent?.summary.top_products.length).toBeGreaterThan(0);

      const approved = await call(owner, "approve_report", { report_id: reportId });
      expect(approved.isError, approved.content[0]?.text).toBeFalsy();
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "published" });

      const done = await call(owner, "get_report_status", { report_id: reportId });
      expect(done.structuredContent).toMatchObject({ status: "published", finished: true, reason: null });
      expect(done.structuredContent?.published_at).toBeTruthy();
      expect(await reportRow(owner.orgId, reportId)).toMatchObject({ status: "published", approved_by: owner.userId });

      // A second approval finds nothing waiting and changes nothing.
      const again = await call(owner, "approve_report", { report_id: reportId });
      expect(again.isError).toBe(true);
      expect(again.content[0]?.text).toMatch(/is published/);
    } finally {
      await introspector.dispose();
    }
  }, LONG);
});

// ---- 2 and 3. Authority at run time --------------------------------------------------
//
// The first try of "publish" fails (as if Neon were waking up), so the real
// publish runs on the retry, 5 seconds later. The test changes the person's
// role right after approve_report returns: after the approval, before the
// publish. The publish step must re-read the roles and refuse.

describe("authority is re-checked right before publishing", () => {
  it("an admin demoted to member between approval and publish: the report is refused, not published", async () => {
    const owner = await newCompany();
    const approver = await colleague(owner, "admin");
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    try {
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "publish" }, new Error("Connection terminated unexpectedly"), 1);
      });
      const { reportId, instance } = await startReport(introspector, owner);
      await instance.waitForStepResult({ name: "save report" });

      const approved = await call(approver, "approve_report", { report_id: reportId });
      expect(approved.isError, approved.content[0]?.text).toBeFalsy();
      await setRole(approver, "member");

      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "refused", reason: expect.stringMatching(/no longer an owner or admin of this company \(now member\)/) });
      const row = await reportRow(owner.orgId, reportId);
      expect(row).toMatchObject({ status: "refused", published_at: null });
      expect(row?.reason).toMatch(/was not published/);

      const status = await call(owner, "get_report_status", { report_id: reportId });
      expect(status.structuredContent).toMatchObject({ status: "refused", finished: true });
    } finally {
      await introspector.dispose();
    }
  }, LONG);

  it("the starter removed from the company between approval and publish: the report is refused", async () => {
    const owner = await newCompany();
    const starter = await colleague(owner, "member");
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    try {
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "publish" }, new Error("Connection terminated unexpectedly"), 1);
      });
      const { reportId, instance } = await startReport(introspector, starter);
      await instance.waitForStepResult({ name: "save report" });

      const approved = await call(owner, "approve_report", { report_id: reportId });
      expect(approved.isError, approved.content[0]?.text).toBeFalsy();
      await removeMember(starter);

      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "refused", reason: expect.stringMatching(/started this report is no longer a member/) });
      expect(await reportRow(owner.orgId, reportId)).toMatchObject({ status: "refused", published_at: null });
    } finally {
      await introspector.dispose();
    }
  }, LONG);
});

// ---- 4. Retries ------------------------------------------------------------------------

describe("a failed step is retried", () => {
  it("March's read fails twice, the third try succeeds, and March's totals are still right", async () => {
    const owner = await newCompany();
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    let reportId = "";
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: `read month ${YEAR}-03` }, new Error("Connection terminated unexpectedly"), 2);
      });
      const started = await startReport(introspector, owner);
      reportId = started.reportId;
      const march = (await started.instance.waitForStepResult({ name: `read month ${YEAR}-03` })) as { orders: number; revenue_cents: number };
      const expectedMarch = await expectedTotals(owner.orgId, `${YEAR}-03-01`, `${YEAR}-04-01`);
      expect(march).toMatchObject({ orders: expectedMarch.orders, revenue_cents: expectedMarch.cents });

      await started.instance.waitForStepResult({ name: "save report" });
      const expected = await expectedTotals(owner.orgId);
      const row = await reportRow(owner.orgId, reportId);
      expect(row).toMatchObject({ status: "awaiting_approval", report: { orders: expected.orders, revenue_cents: expected.cents } });
    } finally {
      await introspector.dispose();
      await terminate(reportId);
    }
  }, LONG);
});

// ---- 5. Nobody approves ----------------------------------------------------------------

describe("an approval that never comes", () => {
  it("times out: the report ends as expired, with a reason, and is not published", async () => {
    const owner = await newCompany();
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    try {
      await introspector.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait for approval" });
      });
      const { reportId, instance } = await startReport(introspector, owner);
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "expired", reason: expect.stringMatching(/No owner or admin approved this report within 7 days/) });

      const status = await call(owner, "get_report_status", { report_id: reportId });
      expect(status.structuredContent).toMatchObject({ status: "expired", finished: true, current_step: null });
      expect(await reportRow(owner.orgId, reportId)).toMatchObject({ status: "expired", published_at: null });
    } finally {
      await introspector.dispose();
    }
  }, LONG);
});

// ---- 6. Tenant isolation ----------------------------------------------------------------

describe("another company can't see or approve a report", () => {
  it("company B's owner gets 'not found' for A's report from both tools, and a forged run for B touches nothing of A's", async () => {
    const a = await newCompany();
    const b = await newCompany();
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    let reportId = "";
    let forgedId = "";
    try {
      const started = await startReport(introspector, a);
      reportId = started.reportId;
      await started.instance.waitForStepResult({ name: "save report" });

      for (const tool of ["get_report_status", "approve_report"]) {
        const attempt = await call(b, tool, { report_id: reportId });
        expect(attempt.isError, tool).toBe(true);
        expect(attempt.content[0]?.text, tool).toMatch(/No report .* was found in this company/);
        expect(JSON.stringify(attempt), tool).not.toContain(a.orgId);
      }
      // Positive control: A sees its own report.
      const own = await call(a, "get_report_status", { report_id: reportId });
      expect(own.structuredContent).toMatchObject({ status: "awaiting_approval" });

      // A run whose envelope says company B but whose reportId is A's: every
      // step works in B's company, where no such report exists, so it stops at
      // "check starter" and A's report is untouched.
      forgedId = crypto.randomUUID();
      await env.SALES_REPORT.create({ id: forgedId, params: { v: 1, envelope: { orgId: b.orgId, userId: b.userId, requestId: "forged" }, reportId, year: YEAR } });
      const forged = (await introspector.get()).at(-1);
      await forged?.waitForStatus("complete");
      expect(await forged?.getOutput()).toEqual({ status: "unknown" });
      expect(await reportRow(a.orgId, reportId)).toMatchObject({ status: "awaiting_approval", approved_by: null });
    } finally {
      await introspector.dispose();
      await terminate(reportId);
    }
  }, LONG);
});

// ---- 7. Only admins approve -------------------------------------------------------------

describe("only an owner or admin may approve", () => {
  it("a member's approve_report is refused and sends nothing: the run keeps waiting", async () => {
    const owner = await newCompany();
    const member = await colleague(owner, "member");
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    let reportId = "";
    try {
      const started = await startReport(introspector, member);
      reportId = started.reportId;
      await started.instance.waitForStepResult({ name: "save report" });

      const attempt = await call(member, "approve_report", { report_id: reportId });
      expect(attempt.isError).toBe(true);
      expect(attempt.content[0]?.text).toMatch(/Forbidden \(403\): only an owner or admin/);

      // Nothing was sent: the row is unchanged...
      expect(await reportRow(owner.orgId, reportId)).toMatchObject({ status: "awaiting_approval", approved_by: null });
      // A member may still read their company's report.
      const status = await call(member, "get_report_status", { report_id: reportId });
      expect(status.structuredContent).toMatchObject({ status: "awaiting_approval", started_by_you: true });

      // ...and the run was still waiting for an approval: the owner's approval
      // is the one that publishes it, approved by the owner, not the member.
      // (The local engine reports a run paused in waitForEvent as "running",
      // so its status alone can't show this.)
      const approved = await call(owner, "approve_report", { report_id: reportId });
      expect(approved.isError, approved.content[0]?.text).toBeFalsy();
      await started.instance.waitForStatus("complete");
      expect(await started.instance.getOutput()).toEqual({ status: "published" });
      expect(await reportRow(owner.orgId, reportId)).toMatchObject({ status: "published", approved_by: owner.userId });
    } finally {
      await introspector.dispose();
      await terminate(reportId);
    }
  }, LONG);
});
