import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { neonDatabase } from "../src/db";
import {
  consumeImportBatch,
  DEAD_LETTER_REASON,
  processDeadLetter,
  processImportMessage,
  retryDelaySeconds,
  type ConsumerDeps,
  type QueueMessage,
} from "../src/imports/consumer";
import { batchOrders, readOrderCsv } from "../src/imports/csv";
import type { ImportMessage } from "../src/imports/messages";
import { createImport } from "../src/imports/store";
import { dedicatedDatabasesFrom, tenantRouter } from "../src/tenant-router";
import { connectNewUser, mcpRequest } from "./helpers";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// Bulk imports (step 12) against a real Neon test database, through the same
// tenant router and D1 membership table the deployed Worker uses.
//
// Most tests build the queue messages exactly as bulk_import_orders does and
// hand them to the consumer one at a time, so the order of events is fixed:
// "consume batch 1, remove the user, consume batch 2" happens in that order.
// The last describe block goes through the real local queue instead.
//
// Each user's company is a copy of Harbor Street Supplies: customers include
// bilal.ahmed@example.com and aisha.khan@example.com; products include
// Stapler and Copy paper A4 (box).

type User = Awaited<ReturnType<typeof connectNewUser>>;
type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- tool results vary by tool

const HEADER = "order_ref,sale_date,customer_email,product,quantity";
const BILAL = "bilal.ahmed@example.com";

const users: User[] = [];
async function newUser(): Promise<User> {
  const user = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", user.orgId);
  users.push(user);
  return user;
}
afterAll(async () => {
  for (const user of users) await deleteCompanyData(user.orgId);
}, 120_000);

// What queue() in src/index.ts builds for each batch.
const deps = (): ConsumerDeps => ({
  authDb: env.AUTH_DB,
  database: tenantRouter(neonDatabase(env.HYPERDRIVE.connectionString), dedicatedDatabasesFrom(env)),
  eventQueue: env.EVENT_QUEUE,
});
const shared = (orgId: string) => ({ orgId, tier: "shared" as const, databaseBinding: null });

// Records an import and builds its messages, as bulk_import_orders does.
async function prepareImport(user: User, csv: string): Promise<{ importId: string; messages: ImportMessage[] }> {
  const batches = batchOrders(readOrderCsv(csv));
  const importId = crypto.randomUUID();
  const totalRows = batches.reduce((n, b) => n + b.length, 0);
  await deps().database.forTenant(shared(user.orgId), (query) => createImport(query, user.orgId, { importId, startedBy: user.userId, totalRows, totalBatches: batches.length }), {
    write: true,
  });
  const envelope = { orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() };
  return { importId, messages: batches.map((rows, i) => ({ v: 1, envelope, importId, batchNo: i + 1, rows })) };
}

const singleLineOrders = (prefix: string, count: number) =>
  `${HEADER}\n${Array.from({ length: count }, (_, i) => `${prefix}-${i + 1},2026-03-01,${BILAL},Stapler,1`).join("\n")}`;

const count = async (sql: string, values: unknown[]) => (await ownerRows<{ n: number }>(sql, values))[0]?.n;
const ordersLike = (orgId: string, prefix: string) => count("SELECT count(*)::int AS n FROM sales WHERE org_id = $1 AND order_ref LIKE $2", [orgId, `${prefix}-%`]);
const rowResults = (orgId: string, importId: string) => count("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1 AND import_id = $2", [orgId, importId]);
const importRecord = async (orgId: string, importId: string) =>
  (await ownerRows<{ status: string; reason: string | null }>("SELECT status, reason FROM imports WHERE org_id = $1 AND import_id = $2", [orgId, importId]))[0];

async function call(user: User, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const response = await mcpRequest(user.accessToken, "tools/call", { name, arguments: args });
  expect(response.status, name).toBe(200);
  const message = (await response.json()) as { result?: Result; error?: { message: string } };
  expect(message.error, name).toBeUndefined();
  return message.result as Result;
}

const setRole = (user: User, role: string) =>
  env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind(role, user.userId, user.orgId).run();
const removeMember = (user: User) => env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(user.userId, user.orgId).run();

// ---- Good and bad rows ----------------------------------------------------------

describe("the consumer writes good orders and records bad rows with a reason", () => {
  let user: User;
  beforeAll(async () => {
    user = await newUser();
  }, 120_000);

  it("imports the good orders, fails the bad ones row by row, and finishes", async () => {
    const csv = [
      HEADER,
      `GB-1,2026-03-01,${BILAL},Stapler,2`,
      `GB-1,2026-03-01,${BILAL},Copy paper A4 (box),1`,
      `GB-2,2026-03-02,aisha.khan@example.com,Stapler,1`,
      `GB-3,2026-03-02,nobody@example.com,Stapler,1`, // not a customer
      `GB-4,2026-03-02,${BILAL},Flux capacitor,1`, // not in the catalog
      `GB-5,2026-02-30,${BILAL},Stapler,1`, // not a real date
      `GB-6,2026-03-02,${BILAL},Stapler,0`, // bad quantity
      `GB-7,2026-03-02,${BILAL},Stapler,1`,
      `GB-7,2026-03-02,${BILAL},Copy paper A4 (box),-1`, // fails, and takes row 9 with it
    ].join("\n");
    const { importId, messages } = await prepareImport(user, csv);
    expect(messages).toHaveLength(1);

    const outcome = await processImportMessage(messages[0], deps());
    expect(outcome).toEqual({ outcome: "processed", imported: 3, failed: 6, skipped: 0, finished: true });
    expect(await ordersLike(user.orgId, "GB")).toBe(2);
    expect(await importRecord(user.orgId, importId)).toMatchObject({ status: "done" });

    const status = await call(user, "get_import_status", { import_id: importId });
    expect(status.isError, status.content[0]?.text).toBeFalsy();
    expect(status.structuredContent).toMatchObject({ status: "done", finished: true, total_rows: 9, rows_imported: 3, rows_failed: 6, rows_not_processed: 0, orders_imported: 2 });
    const reasons = Object.fromEntries((status.structuredContent?.failures as { row: number; reason: string }[]).map((f) => [f.row, f.reason]));
    expect(reasons[5]).toMatch(/is not one of this company's customers/);
    expect(reasons[6]).toMatch(/not in this company's catalog/);
    expect(reasons[7]).toMatch(/not a real date/);
    expect(reasons[8]).toMatch(/quantity/);
    expect(reasons[9]).toMatch(/row\(s\) 10 of the same order failed/);
    expect(reasons[10]).toMatch(/quantity/);
  });

  it("records an order_ref that already exists as a failed row, and the existing order stands", async () => {
    const { importId, messages } = await prepareImport(user, `${HEADER}\nGB-1,2026-03-05,${BILAL},Stapler,9`);
    await processImportMessage(messages[0], deps());
    expect(await ordersLike(user.orgId, "GB")).toBe(2);
    const status = await call(user, "get_import_status", { import_id: importId });
    expect(status.structuredContent?.failures).toEqual([{ row: 2, reason: expect.stringMatching(/already exists in this company/) }]);
  });
});

// ---- At-least-once delivery ---------------------------------------------------

describe("a message delivered twice changes nothing the second time", () => {
  it("skips every row of the repeat, and the order and row counts stay the same", async () => {
    const user = await newUser();
    const { importId, messages } = await prepareImport(user, singleLineOrders("TW", 30));
    const first = await processImportMessage(messages[0], deps());
    expect(first).toMatchObject({ outcome: "processed", imported: 30, failed: 0 });
    const before = { orders: await ordersLike(user.orgId, "TW"), rows: await rowResults(user.orgId, importId) };

    // The import is done now, so the repeat is skipped as finished. To test
    // the row-level guard too, put the import back to running first.
    const again = await processImportMessage(messages[0], deps());
    expect(again).toEqual({ outcome: "already_finished" });
    await deps().database.forTenant(
      shared(user.orgId),
      (query) => query("UPDATE imports SET status = 'running', finished_at = NULL WHERE org_id = $1 AND import_id = $2", [user.orgId, importId]),
      { write: true },
    );
    const repeat = await processImportMessage(messages[0], deps());
    expect(repeat).toMatchObject({ outcome: "processed", imported: 0, failed: 0, skipped: 30 });

    expect({ orders: await ordersLike(user.orgId, "TW"), rows: await rowResults(user.orgId, importId) }).toEqual(before);
    expect(before).toEqual({ orders: 30, rows: 30 });
  }, 120_000);
});

// ---- Authority at run time ------------------------------------------------------

describe("authority at run time: the consumer re-checks the user before every batch", () => {
  it("removes the user mid-import: batch 1 is written, the remaining batches are refused", async () => {
    const user = await newUser();
    const { importId, messages } = await prepareImport(user, singleLineOrders("MID", 150));
    expect(messages).toHaveLength(3);

    expect(await processImportMessage(messages[0], deps())).toMatchObject({ outcome: "processed", imported: 50 });
    await removeMember(user);

    const second = await processImportMessage(messages[1], deps());
    expect(second).toEqual({ outcome: "refused", reason: expect.stringContaining("no longer a member of this company") });
    expect(await processImportMessage(messages[2], deps())).toEqual({ outcome: "already_finished" });

    expect(await ordersLike(user.orgId, "MID")).toBe(50);
    expect(await rowResults(user.orgId, importId)).toBe(50);
    expect(await importRecord(user.orgId, importId)).toEqual({ status: "refused", reason: expect.stringMatching(/^Stopped at batch 2 of 3/) });
  }, 120_000);

  it("demotes the user to member mid-import: the remaining batches are refused", async () => {
    const user = await newUser();
    const { importId, messages } = await prepareImport(user, singleLineOrders("DEM", 100));
    expect(await processImportMessage(messages[0], deps())).toMatchObject({ outcome: "processed", imported: 50 });
    await setRole(user, "member");
    expect(await processImportMessage(messages[1], deps())).toEqual({ outcome: "refused", reason: expect.stringContaining("no longer an owner or admin") });
    expect(await ordersLike(user.orgId, "DEM")).toBe(50);
    expect(await importRecord(user.orgId, importId)).toMatchObject({ status: "refused" });
    await setRole(user, "owner");
  }, 120_000);
});

// ---- Tenant isolation -----------------------------------------------------------

describe("tenant isolation: an import can't write into another company", () => {
  let a: User;
  let b: User;
  beforeAll(async () => {
    [a, b] = [await newUser(), await newUser()];
  }, 120_000);

  it("a message naming company B with A's import ID writes nothing anywhere", async () => {
    const { importId, messages } = await prepareImport(a, singleLineOrders("XT", 3));
    const forged = { ...messages[0], envelope: { orgId: b.orgId, userId: b.userId, requestId: "forged" } };
    expect(await processImportMessage(forged, deps())).toEqual({ outcome: "unknown_import" });
    expect(await ordersLike(a.orgId, "XT")).toBe(0);
    expect(await ordersLike(b.orgId, "XT")).toBe(0);
    expect(await importRecord(a.orgId, importId)).toMatchObject({ status: "queued" });
    // Positive control: the real message writes A's orders, as A.
    expect(await processImportMessage(messages[0], deps())).toMatchObject({ outcome: "processed", imported: 3 });
    expect(await ordersLike(a.orgId, "XT")).toBe(3);
  }, 120_000);

  it("a message naming another user of the same company than the one who started it writes nothing", async () => {
    const { messages } = await prepareImport(a, singleLineOrders("XU", 2));
    const otherUser = { ...messages[0], envelope: { ...messages[0].envelope, userId: b.userId } };
    expect(await processImportMessage(otherUser, deps())).toEqual({ outcome: "unknown_import" });
    expect(await ordersLike(a.orgId, "XU")).toBe(0);
  });

  it("get_import_status shows another company's import exactly like one that doesn't exist", async () => {
    const { importId } = await prepareImport(a, singleLineOrders("XS", 1));
    const theirs = await call(b, "get_import_status", { import_id: importId });
    const nobody = await call(b, "get_import_status", { import_id: "00000000-0000-4000-8000-000000000000" });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0]?.text.replace(importId, "<id>")).toBe(nobody.content[0]?.text.replace("00000000-0000-4000-8000-000000000000", "<id>"));
    // Positive control: A sees its own.
    expect((await call(a, "get_import_status", { import_id: importId })).isError).toBeFalsy();
  });
});

// ---- Retries and the dead-letter queue -------------------------------------------

describe("retries and the dead-letter queue", () => {
  const fakeMessage = (body: unknown, attempts = 1) => ({
    id: crypto.randomUUID(),
    body,
    attempts,
    ack: vi.fn<() => void>(),
    retry: vi.fn<(options?: { delaySeconds?: number }) => void>(),
  }) satisfies QueueMessage;

  it("acks a message that doesn't match the schema instead of retrying it forever", async () => {
    const message = fakeMessage({ hello: "world" });
    await consumeImportBatch([message], deps());
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it("retries, with back-off, when the database fails, and writes nothing", async () => {
    const user = await newUser();
    const { messages } = await prepareImport(user, singleLineOrders("RT", 2));
    const broken: ConsumerDeps = { eventQueue: env.EVENT_QUEUE, authDb: env.AUTH_DB, database: { forTenant: () => Promise.reject(new Error("Neon is asleep")) } };
    const message = fakeMessage(messages[0], 2);
    await consumeImportBatch([message], broken);
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(message.ack).not.toHaveBeenCalled();
    expect(await ordersLike(user.orgId, "RT")).toBe(0);
    expect([1, 2, 3, 10].map(retryDelaySeconds)).toEqual([30, 60, 120, 600]);
  }, 120_000);

  it("the dead-letter consumer marks a lost batch's rows failed, so the import still finishes", async () => {
    const user = await newUser();
    const { importId, messages } = await prepareImport(user, singleLineOrders("DL", 60));
    expect(await processImportMessage(messages[0], deps())).toMatchObject({ outcome: "processed", imported: 50, finished: false });
    // Batch 2 ran out of retries and landed in the dead-letter queue.
    expect(await processDeadLetter(messages[1], deps())).toBe("marked_failed");

    const status = await call(user, "get_import_status", { import_id: importId });
    expect(status.structuredContent).toMatchObject({ status: "done", finished: true, rows_imported: 50, rows_failed: 10, rows_not_processed: 0 });
    expect(status.structuredContent?.failures[0]).toEqual({ row: 52, reason: DEAD_LETTER_REASON });
    // A repeat of the dead letter changes nothing.
    expect(await processDeadLetter(messages[1], deps())).toBe("already_finished");
    expect(await rowResults(user.orgId, importId)).toBe(60);
  }, 120_000);
});

// ---- The tools, through /mcp and the real local queue ----------------------------

describe("bulk_import_orders and get_import_status through /mcp", () => {
  let user: User;
  beforeAll(async () => {
    user = await newUser();
  }, 120_000);

  it("refuses a member, saying why", async () => {
    await setRole(user, "member");
    try {
      const result = await call(user, "bulk_import_orders", { csv: singleLineOrders("MB", 1) });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/only an owner or admin/);
    } finally {
      await setRole(user, "owner");
    }
  });

  it("refuses a file with the wrong header before anything is queued", async () => {
    const result = await call(user, "bulk_import_orders", { csv: "ref,date\nX,2026-01-01" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/must be exactly the header/);
    expect(await count("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [user.orgId])).toBe(0);
  });

  it("answers at once with an import ID, and the queue consumer finishes the import in the background", async () => {
    const csv = `${singleLineOrders("E2E", 3)}\nE2E-BAD,2026-03-01,${BILAL},Flux capacitor,1`;
    const started = await call(user, "bulk_import_orders", { csv });
    expect(started.isError, started.content[0]?.text).toBeFalsy();
    expect(started.structuredContent).toMatchObject({ rows: 4, orders: 4, batches: 1 });
    const importId = started.structuredContent?.import_id as string;

    // The local queue delivers the batch to the Worker's queue() handler
    // (max_batch_timeout is 5 s). Poll as the model would.
    let status: Result | undefined;
    for (let i = 0; i < 30; i += 1) {
      status = await call(user, "get_import_status", { import_id: importId });
      if (status.structuredContent?.finished) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    expect(status?.structuredContent).toMatchObject({ status: "done", finished: true, rows_imported: 3, rows_failed: 1 });
    expect(await ordersLike(user.orgId, "E2E")).toBe(3);
  }, 90_000);
});
