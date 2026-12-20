import { describeError, type Query } from "../db";
import { announceEvents, type EventQueue } from "../events/messages";
import { lockEvents, recordOrderEvents } from "../events/store";
import type { CreateOrderOutput } from "../sales/schema";
import type { TenantEnvelope } from "../tenant";
import { createOrder, DuplicateOrderRefError, OrderInputError } from "../sales/create-order";
import { isLowerPlan, PLAN_ENDED_REASON } from "../billing/plans";
import { readPlan } from "../billing/store";
import { jobEntry, SERVICE, writeAudit } from "../audit";
import { currentRole, routedTenant } from "../authority";
import type { TenantDatabase } from "../tenant-router";
import { type SpanAttributes, traced } from "../trace";
import { checkOrderRows, importMessageSchema, ordersIn, shown, type ImportMessage, type ValidOrder } from "./messages";
import { finishIfComplete, lockImport, recordRows, rowsAlreadyRecorded, setStatus, type RowResult } from "./store";

// The queue consumers (step 12). queue() in src/index.ts hands each batch of
// messages here. Two rules shape everything below:
//
// 1. Delivery is AT LEAST ONCE, so a message may arrive twice. Each message is
//    one Neon transaction that writes its orders AND their rows' results in
//    import_rows together, skipping rows that already have one. A repeated
//    message finds its rows done and writes nothing: the import ID plus the
//    row number is the idempotency key.
//
// 2. The work runs long after the request that started it, so the user may
//    have been removed or demoted since. Before EVERY batch, the consumer
//    re-reads the user's membership and role in D1. If the right to import is
//    gone, the import is stopped and marked refused with a reason, and this and
//    every later batch writes nothing.
//
// Which errors retry the message, and which don't:
//   - no retry (ack): a bad row (recorded as failed with its reason), a
//     message that doesn't match the schema, an import that doesn't exist for
//     the envelope's company or wasn't started by its user, an import already
//     finished or refused, a user who lost the right to import. Retrying any
//     of these would give the same answer every time.
//   - retry (with back-off): anything else that throws, such as D1 or Neon
//     not answering, a timeout, or a dedicated database this Worker can't
//     reach. Those can pass; after max_retries the message goes to the
//     dead-letter queue, whose consumer marks its rows failed.

// The roles that may import orders. Members can still create one order at a
// time with create_order; a bulk write is for owners and admins.
export const IMPORT_ROLES = ["owner", "admin"] as const;

export interface ConsumerDeps {
  // The sign-in database: membership, role and the company's tier.
  authDb: D1Database;
  // The step 7 tenant router: every write goes through forTenant(), so the
  // company is set for row-level security from the ENVELOPE.
  database: TenantDatabase;
  // The sales-events queue (step 15): an import can reach the monthly target.
  eventQueue: EventQueue;
}

// The parts of a queue message the consumer uses. Cloudflare's Message fits.
export interface QueueMessage {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export type BatchOutcome =
  | { outcome: "processed"; imported: number; failed: number; skipped: number; finished: boolean }
  | { outcome: "refused"; reason: string }
  | { outcome: "already_finished" }
  | { outcome: "unknown_import" }
  | { outcome: "malformed" };

// Back-off for a retried message: 30 s, 60 s, 120 s... at most 10 minutes.
export const retryDelaySeconds = (attempts: number) => Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);

export async function consumeImportBatch(messages: readonly QueueMessage[], deps: ConsumerDeps): Promise<void> {
  for (const message of messages) {
    try {
      const result = await traced("queue.message", spanOf(message), async (span) => {
        const result = await processImportMessage(message.body, deps);
        span.setAttributes({ "app.outcome": result.outcome });
        return result;
      });
      log("import_batch", message, result.outcome);
      message.ack();
    } catch (error) {
      log("import_batch", message, "retry", describeError(error));
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

export async function processImportMessage(body: unknown, deps: ConsumerDeps): Promise<BatchOutcome> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) return { outcome: "malformed" };
  const message = parsed.data;
  const { envelope } = message;

  const tenant = await routedTenant(deps.authDb, envelope.orgId);

  const outcome = await deps.database.forTenant<BatchOutcome>(
    tenant,
    async (query) => {
      const record = await lockImport(query, envelope.orgId, message.importId);
      // The envelope's company has no such import, or someone else started
      // it: never write anything for it. Reads the same as "doesn't exist".
      if (!record || record.started_by !== envelope.userId) return { outcome: "unknown_import" } as const;
      if (record.status !== "queued" && record.status !== "running") return { outcome: "already_finished" } as const;

      // Read now, for this batch, with the import locked and nothing left to
      // wait for: the next thing that happens is the writing. The role
      // captured when the import began proves nothing about today's.
      const role = await currentRole(deps.authDb, envelope);
      if (role === null || !(IMPORT_ROLES as readonly string[]).includes(role)) {
        const reason =
          role === null
            ? `Stopped at batch ${message.batchNo} of ${record.total_batches}: the person who started this import is no longer a member of this company, so the remaining rows were not imported.`
            : `Stopped at batch ${message.batchNo} of ${record.total_batches}: the person who started this import is no longer an owner or admin of this company, so the remaining rows were not imported.`;
        await setStatus(query, envelope.orgId, message.importId, "refused", reason);
        await writeAudit(query, envelope.orgId, jobEntry(envelope, "import", "refused", role === null ? "not_a_member" : "not_an_admin"));
        return { outcome: "refused", reason } as const;
      }

      // The same question about the plan (step 20): an import of a size only a
      // paid plan allows must not finish after the company has cancelled it.
      if (isLowerPlan((await readPlan(query, envelope.orgId)).plan, message.plan ?? "free")) {
        const reason = `Stopped at batch ${message.batchNo} of ${record.total_batches}. ${PLAN_ENDED_REASON}`;
        await setStatus(query, envelope.orgId, message.importId, "refused", reason);
        await writeAudit(query, envelope.orgId, jobEntry(envelope, "import", "refused", "plan_ended"));
        return { outcome: "refused", reason } as const;
      }

      await setStatus(query, envelope.orgId, message.importId, "running");
      const counts = await writeOrders(query, envelope, message);
      const finished = await finishIfComplete(query, envelope.orgId, message.importId);
      await writeAudit(query, envelope.orgId, jobEntry(envelope, "import", "ok"));
      return { outcome: "processed", ...counts, finished } as const;
    },
    { write: true },
  );
  // After the commit: if these orders took the month to its target, the event
  // is in the outbox and the publisher should look.
  if (outcome.outcome === "processed" && outcome.imported > 0) await announceEvents(deps.eventQueue, envelope);
  return outcome;
}

// Each order in the batch, in its own savepoint: a bad order is rolled back
// alone and recorded as failed, while the good ones in the same message stay.
async function writeOrders(query: Query, envelope: TenantEnvelope, message: ImportMessage) {
  const { orgId } = envelope;
  // Before any order is written, like create_order (see lockEvents).
  await lockEvents(query, orgId);
  const saved: CreateOrderOutput[] = [];
  const done = await rowsAlreadyRecorded(query, orgId, message.importId, message.rows.map((r) => r.rowNo));
  let imported = 0;
  let failed = 0;
  let skipped = 0;

  for (const rows of ordersIn(message.rows)) {
    // An order and its rows' results commit together, so either all of its
    // rows have a result or none do. Rows with a result: a repeat delivery.
    if (rows.some((row) => done.has(row.rowNo))) {
      skipped += rows.length;
      continue;
    }
    const checked = checkOrderRows(rows);
    let results: RowResult[];
    if (!checked.ok) {
      results = checked.failures.map((f) => ({ rowNo: f.rowNo, ok: false, reason: f.reason }));
    } else {
      results = await saveOrder(query, orgId, checked.order, saved);
    }
    await recordRows(query, orgId, message.importId, results);
    for (const result of results) {
      if (result.ok) imported += 1;
      else failed += 1;
    }
  }
  // The whole batch at once: it can reach the monthly target, but an import
  // sends no order.created events (src/events/definitions.ts says why).
  await recordOrderEvents(query, envelope, saved, { announceEach: false });
  return { imported, failed, skipped };
}

async function saveOrder(query: Query, orgId: string, order: ValidOrder, saved: CreateOrderOutput[]): Promise<RowResult[]> {
  await query("SAVEPOINT import_order");
  try {
    const created = await createOrder(query, orgId, order);
    await query("RELEASE SAVEPOINT import_order");
    saved.push(created);
    return order.rowNos.map((rowNo) => ({ rowNo, ok: true, orderRef: order.orderRef }));
  } catch (error) {
    // A Postgres error (a duplicate order number included) leaves the
    // transaction unusable until it is rolled back to the savepoint.
    await query("ROLLBACK TO SAVEPOINT import_order");
    if (!(error instanceof OrderInputError)) throw error; // not the row's fault: retry the message
    const reason = orderProblem(error, order);
    return order.rowNos.map((rowNo, index) => ({
      rowNo,
      ok: false,
      reason: index === 0 ? reason : `Not imported: ${reason}`,
    }));
  }
}

// createOrder's errors are written for the model; these are written for the
// person fixing a spreadsheet, and short.
function orderProblem(error: OrderInputError, order: ValidOrder): string {
  if (error instanceof DuplicateOrderRefError) {
    return `order_ref ${shown(order.orderRef)} already exists in this company. Use a new order_ref, or leave this order out if it was imported before.`;
  }
  if (error.message.startsWith("No customer")) {
    return `customer_email ${shown(order.customerEmail)} is not one of this company's customers. Add the customer first, or fix the email.`;
  }
  if (error.message.startsWith("No product")) {
    const named = /^No product named (.+?) was found/.exec(error.message)?.[1] ?? "";
    return `product ${named.slice(0, 120)} is not in this company's catalog. Product names must match exactly.`;
  }
  return error.message.slice(0, 280);
}

// ---- The dead-letter queue ----------------------------------------------------

export const DEAD_LETTER_REASON =
  "Could not be processed after several tries because of a problem on the server, not in this row. Import this row again.";

// A message lands here after its last retry. Its rows get a failure reason,
// so the import still finishes instead of waiting for rows that will never
// come. This only records results for the company's own import; it writes no
// order, so it needs no role check. No person is behind it, so it runs, and
// is audited, as its own service identity, not in the importer's name. If even this fails three times, the
// message is dropped and the log says so.
export async function consumeDeadLetters(messages: readonly QueueMessage[], deps: Omit<ConsumerDeps, "eventQueue">): Promise<void> {
  for (const message of messages) {
    try {
      const outcome = await traced("queue.message", { ...spanOf(message), "app.dead_letter": true }, async (span) => {
        const outcome = await processDeadLetter(message.body, deps);
        span.setAttributes({ "app.outcome": outcome });
        return outcome;
      });
      log("import_dead_letter", message, outcome);
      message.ack();
    } catch (error) {
      log("import_dead_letter", message, "retry", describeError(error));
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

export async function processDeadLetter(body: unknown, deps: Omit<ConsumerDeps, "eventQueue">): Promise<"marked_failed" | "already_finished" | "unknown_import" | "malformed"> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) return "malformed";
  const message = parsed.data;
  const { envelope } = message;
  const tenant = await routedTenant(deps.authDb, envelope.orgId);

  return deps.database.forTenant(
    tenant,
    async (query) => {
      const record = await lockImport(query, envelope.orgId, message.importId);
      if (!record || record.started_by !== envelope.userId) return "unknown_import" as const;
      if (record.status !== "queued" && record.status !== "running") return "already_finished" as const;
      const done = await rowsAlreadyRecorded(query, envelope.orgId, message.importId, message.rows.map((r) => r.rowNo));
      const results: RowResult[] = message.rows.filter((r) => !done.has(r.rowNo)).map((r) => ({ rowNo: r.rowNo, ok: false, reason: DEAD_LETTER_REASON }));
      await recordRows(query, envelope.orgId, message.importId, results);
      await finishIfComplete(query, envelope.orgId, message.importId);
      await writeAudit(query, envelope.orgId, jobEntry({ ...envelope, userId: SERVICE.importDeadLetters }, "import", "failed"));
      return "marked_failed" as const;
    },
    { write: true },
  );
}

// currentRole() and routedTenant() moved to src/authority.ts in step 13, so
// the report Workflow re-checks authority with the same code.

// One structured line per message: who, which import, what happened. Never a
// row value: logs are read by people outside the company.
// Which import a message is about, read with care: it may not fit the schema.
function idsOf(message: QueueMessage) {
  const body = message.body as Partial<ImportMessage> | null;
  return {
    orgId: typeof body?.envelope?.orgId === "string" ? body.envelope.orgId : null,
    userId: typeof body?.envelope?.userId === "string" ? body.envelope.userId : null,
    requestId: typeof body?.envelope?.requestId === "string" ? body.envelope.requestId : null,
    importId: typeof body?.importId === "string" ? body.importId : null,
    batchNo: typeof body?.batchNo === "number" ? body.batchNo : null,
  };
}

// A queue message starts a trace of its own, so the request ID is what ties it
// to the tool call that sent it.
function spanOf(message: QueueMessage): SpanAttributes {
  const ids = idsOf(message);
  return {
    "messaging.destination.name": "order-imports",
    "app.attempts": message.attempts,
    "app.org_id": ids.orgId ?? undefined,
    "app.request_id": ids.requestId ?? undefined,
    "app.import_id": ids.importId ?? undefined,
  };
}

function log(event: string, message: QueueMessage, outcome: string, error?: Record<string, string>): void {
  const line = {
    event,
    messageId: message.id,
    attempts: message.attempts,
    ...idsOf(message),
    outcome,
    ...(error ? { error } : {}),
  };
  if (outcome === "retry") console.error(line);
  else console.log(line);
}
