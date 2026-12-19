import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { neonDatabase } from "../src/db";
import { consumeImportBatch } from "../src/imports/consumer";
import { tenantObjectName } from "../src/tenant";
import { tenantRouter } from "../src/tenant-router";
import { userStateFor } from "../src/user-state";
import { connectNewUser, mcpRequest } from "./helpers";
import { ownerRows, ownerWrite } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// What happens when background work can't even start (step 17): the queue or
// the Workflow engine refuses, after the tool has already written its record.
// The user must be told, the record must say "failed", and nothing may be left
// looking as if it were still running.

type User = Awaited<ReturnType<typeof connectNewUser>>;
type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };

let user: User;
beforeAll(async () => {
  user = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", user.orgId);
}, 120_000);
afterAll(() => deleteCompanyData(user.orgId), 120_000);
afterEach(() => vi.restoreAllMocks());

async function call(name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const response = await mcpRequest(user.accessToken, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: Result }).result;
}

// The error text of the thing that broke. It must reach neither user nor log.
const INSIDE = "internal-engine-detail-42";

function capturedErrors(): () => string {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  return () => JSON.stringify(spy.mock.calls);
}

describe("bulk_import_orders when the queue is down", () => {
  const csv = `order_ref,sale_date,customer_email,product,quantity\n${Array.from({ length: 1_050 }, (_, i) => `QD-${i},2026-03-01,bilal.ahmed@example.com,Stapler,1`).join("\n")}`;

  it("says nothing was imported, marks the import failed, and imports nothing from the half already sent", async () => {
    // 21 batches go in two sends: the first works, the second fails.
    const sent: unknown[] = [];
    const queue = vi.spyOn(env.IMPORT_QUEUE, "sendBatch").mockImplementation(async (messages) => {
      if (sent.length > 0) throw new Error(INSIDE);
      sent.push(...messages);
      return undefined as never;
    });
    const errors = capturedErrors();
    const result = await call("bulk_import_orders", { csv });
    expect(queue).toHaveBeenCalledTimes(2);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/nothing was imported/);
    expect(JSON.stringify(result)).not.toContain(INSIDE);
    expect(errors()).toContain("import_send_failed");
    expect(errors()).not.toContain(INSIDE);

    const imports = await ownerRows<{ status: string }>("SELECT status FROM imports WHERE org_id = $1", [user.orgId]);
    expect(imports).toEqual([{ status: "failed" }]);

    // The batches that did get out arrive later. The consumer must skip them.
    const acks: string[] = [];
    const [first] = sent as { body: unknown }[];
    await consumeImportBatch([{ id: "late", body: first?.body, attempts: 1, ack: () => void acks.push("late"), retry: () => {} }], {
      authDb: env.AUTH_DB,
      database: tenantRouter(neonDatabase(env.HYPERDRIVE.connectionString), new Map()),
      eventQueue: env.EVENT_QUEUE,
    });
    expect(acks).toEqual(["late"]);
    expect(await ownerRows("SELECT 1 FROM sales WHERE org_id = $1 AND order_ref LIKE 'QD-%'", [user.orgId])).toEqual([]);
  }, 60_000);
});

describe("a report when the Workflow engine is down", () => {
  it.each([
    ["start_sales_report", { year: 2025 }],
    ["generate_sales_report", { from_month: "2024-01", to_month: "2024-03" }],
  ])("%s: says so, marks the report failed, and lets the next try start", async (tool, args) => {
    const create = vi.spyOn(env.SALES_REPORT, "create").mockRejectedValue(new Error(INSIDE));
    const errors = capturedErrors();
    const failed = await call(tool, args);
    expect(create).toHaveBeenCalledOnce();
    expect(failed.isError).toBe(true);
    expect(failed.content[0]?.text).toMatch(/could not be started/);
    expect(JSON.stringify(failed)).not.toContain(INSIDE);
    expect(errors()).toContain("report_start_failed");
    expect(errors()).not.toContain(INSIDE);
    const open = await ownerRows("SELECT 1 FROM sales_reports WHERE org_id = $1 AND status NOT IN ('failed', 'refused', 'expired', 'published', 'cancelled')", [user.orgId]);
    expect(open, "a report left open would block every later one for that year").toEqual([]);

    // The engine is back. Only create() is replaced, so no real run is left over.
    create.mockReset().mockResolvedValue({ id: "x" } as never);
    const again = await call(tool, args);
    expect(again.isError, again.content[0]?.text).toBeFalsy();
    await ownerCloseReports(user.orgId);
  }, 60_000);
});

describe("the UserState alarm when its storage fails", () => {
  it("logs the kind of error only, and sets itself again instead of giving up", async () => {
    const tenant = { orgId: `org-${crypto.randomUUID()}`, userId: `user-${crypto.randomUUID()}` };
    await userStateFor(env.USER_STATE, tenant).updateDraft({ customerEmail: "private@example.test", lines: [{ product: "Stapler", quantity: 1 }] });
    const errors = capturedErrors();
    const next = await runInDurableObject(env.USER_STATE.getByName(tenantObjectName(tenant)), async (instance, ctx) => {
      await ctx.storage.deleteAlarm();
      ctx.storage.sql.exec("DROP TABLE draft");
      await instance.alarm();
      return ctx.storage.getAlarm();
    });
    expect(next).toBeGreaterThan(Date.now());
    expect(next).toBeLessThan(Date.now() + 10 * 60_000);
    expect(errors()).toContain("user_state_alarm_failed");
    expect(errors()).not.toContain("private@example.test");
  });
});

async function ownerCloseReports(orgId: string): Promise<void> {
  await ownerWrite("UPDATE sales_reports SET status = 'failed', reason = 'closed by the test' WHERE org_id = $1 AND status = 'queued'", [orgId]);
}
