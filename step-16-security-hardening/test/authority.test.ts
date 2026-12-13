import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { SERVICE } from "../src/audit";
import { currentRole } from "../src/authority";
import { neonDatabase } from "../src/db";
import { SWEEP_IDENTITY } from "../src/events/publisher";
import { processDeadLetter, processImportMessage, type ConsumerDeps } from "../src/imports/consumer";
import { batchOrders, readOrderCsv } from "../src/imports/csv";
import { createImport } from "../src/imports/store";
import { askToConfirmStep, checkStarter, publishStep, readMonthStep, saveReportStep } from "../src/reports/workflow";
import { createReport } from "../src/reports/store";
import { dedicatedDatabasesFrom, tenantRouter } from "../src/tenant-router";
import { connectNewUser } from "./helpers";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// SECURITY.md R4: work that runs after the request checks the person's rights
// as they are now, in the same transaction as the change and right before it.
// Each background step is called directly, so "start, remove the person, next
// step" happens in exactly that order.

type User = Awaited<ReturnType<typeof connectNewUser>>;
const orgs: string[] = [];
async function newUser(): Promise<User> {
  const user = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", user.orgId);
  orgs.push(user.orgId);
  return user;
}
afterAll(async () => {
  for (const org of orgs) await deleteCompanyData(org);
}, 120_000);

const deps = (): ConsumerDeps => ({
  authDb: env.AUTH_DB,
  database: tenantRouter(neonDatabase(env.HYPERDRIVE.connectionString), dedicatedDatabasesFrom(env)),
  eventQueue: env.EVENT_QUEUE,
});
const shared = (orgId: string) => ({ orgId, tier: "shared" as const, databaseBinding: null });
const remove = (user: User) => env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?1').bind(user.userId).run();
const setRole = (user: User, role: string) => env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2').bind(role, user.userId).run();
const audit = (orgId: string) =>
  ownerRows<{ actor: string; action: string; outcome: string; detail: string | null }>("SELECT actor, action, outcome, detail FROM audit_log WHERE org_id = $1 AND action LIKE 'job:%' ORDER BY at", [orgId]);

describe("an import whose starter loses the right halfway", () => {
  async function started(user: User, orders: number) {
    const csv = `order_ref,sale_date,customer_email,product,quantity\n${Array.from({ length: orders }, (_, i) => `AU-${i},2026-03-01,aisha.khan@example.com,Stapler,1`).join("\n")}`;
    const batches = batchOrders(readOrderCsv(csv));
    const importId = crypto.randomUUID();
    await deps().database.forTenant(shared(user.orgId), (q) => createImport(q, user.orgId, { importId, startedBy: user.userId, totalRows: orders, totalBatches: batches.length }), { write: true });
    const envelope = { orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() };
    return batches.map((rows, i) => ({ v: 1 as const, envelope, importId, batchNo: i + 1, rows }));
  }
  const saved = async (user: User) => (await ownerRows<{ n: number }>("SELECT count(*)::int AS n FROM sales WHERE org_id = $1 AND order_ref LIKE 'AU-%'", [user.orgId]))[0]?.n;

  it.each([
    ["removed", remove, "not_a_member"],
    ["demoted", (user: User) => setRole(user, "member"), "not_an_admin"],
  ] as const)("%s: the next batch writes nothing, and the audit log says why", async (_what, change, detail) => {
    const user = await newUser();
    const messages = await started(user, 100);
    expect(await processImportMessage(messages[0], deps())).toMatchObject({ outcome: "processed", imported: 50 });
    await change(user);
    expect(await processImportMessage(messages[1], deps())).toMatchObject({ outcome: "refused" });
    expect(await saved(user)).toBe(50);
    expect(await audit(user.orgId)).toEqual([
      { actor: user.userId, action: "job:import", outcome: "ok", detail: null },
      { actor: user.userId, action: "job:import", outcome: "refused", detail },
    ]);
  }, 120_000);

  it("reads the role after the import is locked: a removal while it waits still counts", async () => {
    const user = await newUser();
    const [message] = await started(user, 1);
    const real = deps();
    // Removes the person just after the transaction has begun.
    const late: ConsumerDeps = {
      ...real,
      database: {
        forTenant: (tenant, work, options) =>
          real.database.forTenant(
            tenant,
            async (query) => {
              await remove(user);
              return work(query);
            },
            options,
          ),
      },
    };
    expect(await processImportMessage(message, late)).toMatchObject({ outcome: "refused" });
    expect(await saved(user)).toBe(0);
  }, 60_000);

  it("a lost batch is closed under the service's own identity, which can't write an order", async () => {
    const user = await newUser();
    const [message] = await started(user, 1);
    expect(await processDeadLetter(message, deps())).toBe("marked_failed");
    expect(await saved(user)).toBe(0);
    expect(await audit(user.orgId)).toEqual([{ actor: SERVICE.importDeadLetters, action: "job:import", outcome: "failed", detail: null }]);
    // The same identity on an import message is refused before anything is read.
    const asService = { ...message, envelope: { ...message?.envelope, userId: SERVICE.importDeadLetters } };
    expect(await processImportMessage(asService, deps())).not.toMatchObject({ outcome: "processed" });
  }, 60_000);
});

describe("a report whose starter or approver loses the right halfway", () => {
  async function running(user: User) {
    const reportId = crypto.randomUUID();
    await deps().database.forTenant(shared(user.orgId), (q) => createReport(q, user.orgId, { reportId, startedBy: user.userId, year: 2026 }), { write: true });
    const params = { v: 1 as const, envelope: { orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() }, reportId, year: 2026 };
    expect(await checkStarter(deps(), params)).toEqual({ status: "running" });
    return params;
  }
  const status = async (p: { envelope: { orgId: string }; reportId: string }) =>
    (await ownerRows<{ status: string; has: boolean }>("SELECT status, report IS NOT NULL AS has FROM sales_reports WHERE org_id = $1 AND report_id = $2", [p.envelope.orgId, p.reportId]))[0];

  it("removed before a month is read: no sales are read and the report is refused", async () => {
    const user = await newUser();
    const params = await running(user);
    expect(await readMonthStep(deps(), params, "2026-01")).toMatchObject({ month: "2026-01" });
    await remove(user);
    expect(await readMonthStep(deps(), params, "2026-02")).toEqual({ refused: expect.stringContaining("no longer a member") });
    expect(await status(params)).toEqual({ status: "refused", has: false });
    expect(await audit(user.orgId)).toEqual([{ actor: user.userId, action: "job:report", outcome: "refused", detail: "not_a_member" }]);
  }, 60_000);

  it("removed before the size question, or before the report is saved: refused", async () => {
    for (const step of ["ask", "save"] as const) {
      const user = await newUser();
      const params = await running(user);
      await remove(user);
      const outcome = step === "ask" ? await askToConfirmStep(deps(), { ...params, task: { fromMonth: "2026-01", toMonth: "2026-12", confirm: true } }) : await saveReportStep(deps(), params, []);
      expect(outcome).toMatchObject({ refused: expect.stringContaining("no longer a member") });
      expect(await status(params)).toEqual({ status: "refused", has: false });
    }
  }, 90_000);

  it.each([
    ["demoted", (user: User) => setRole(user, "member"), "not_an_admin"],
    ["removed", remove, "not_a_member"],
  ] as const)("the approver %s after approving: it isn't published", async (_what, change, detail) => {
    const user = await newUser();
    const params = await running(user);
    expect(await saveReportStep(deps(), params, [])).toMatchObject({ saved: true });
    await change(user);
    expect(await publishStep(deps(), params, { approverUserId: user.userId, requestId: crypto.randomUUID() })).toMatchObject({ status: "refused" });
    expect(await status(params)).toMatchObject({ status: "refused" });
    expect(await audit(user.orgId)).toEqual([{ actor: user.userId, action: "job:report", outcome: "refused", detail }]);
  }, 60_000);
});

describe("service identities", () => {
  it("hold no membership, so every check of a person's rights refuses them", async () => {
    const user = await newUser();
    expect(SWEEP_IDENTITY).toBe(SERVICE.eventSweep);
    for (const userId of Object.values(SERVICE)) expect(await currentRole(env.AUTH_DB, { orgId: user.orgId, userId })).toBeNull();
  });
});
