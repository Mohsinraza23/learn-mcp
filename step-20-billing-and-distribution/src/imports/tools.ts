import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeError } from "../db";
import { recoverable, toolError, TRY_AGAIN } from "../errors";
import { scopeFor } from "../scopes";
import { CONFIRM_NOTE, confirmationToken } from "../confirm";
import { rateLimited, RATE_LIMIT_NOTE } from "../rate-limit";
import { isAdmin, tenantEnvelope } from "../tenant";
import type { ToolDeps } from "../tools";
import { traced } from "../trace";
import { batchOrders, CSV_HEADER, CsvShapeError, IMPORT_LIMITS, readOrderCsv } from "./csv";
import type { ImportMessage } from "./messages";
import { createImport, readFailures, readImportSummary, setStatus } from "./store";

// The two import tools (step 12). bulk_import_orders is the PRODUCER: it
// checks the file's shape, records the import, sends the batches to the queue
// and answers at once. The Worker's queue() consumer does the writing later
// (src/imports/consumer.ts), and get_import_status reports how far it got.

// Each call starts a NEW import, so the same call twice imports twice (the
// second finds every order_ref taken and records those rows as failed). Not
// idempotent; not destructive, because it only adds orders.
const STARTS_WORK = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const onlyThese = (tool: string, takes: string) => ({
  error: (issue: { code: string; keys?: string[] }) =>
    issue.code === "unrecognized_keys"
      ? `Unknown argument(s): ${(issue.keys ?? []).join(", ")}. ${tool} takes ${takes}, and always acts on the company you connected to.`
      : undefined,
});

const bulkImportInput = z.strictObject(
  {
    csv: z
      .string({ error: "csv must be the CSV file's text." })
      .min(1, "csv must be the CSV file's text.")
      .max(IMPORT_LIMITS.chars, `csv may be at most ${IMPORT_LIMITS.chars} characters. Split the file and import each part.`)
      .describe(
        `The CSV text, starting with the header line ${CSV_HEADER}. One row per order line: rows with the same order_ref are one order, so they need the same sale_date (YYYY-MM-DD) and customer_email. product is the exact catalog name; quantity is 1 to 10000. At most ${IMPORT_LIMITS.rows} rows and ${IMPORT_LIMITS.chars} characters.`,
      ),
    confirmation_token: confirmationToken,
  },
  onlyThese("bulk_import_orders", "only csv and confirmation_token"),
);
type BulkImportInput = z.infer<typeof bulkImportInput>;

const bulkImportOutput = z.object({
  import_id: z.string().describe("Pass this to get_import_status to see how the import is going."),
  rows: z.number().int().describe("How many CSV rows were queued."),
  orders: z.number().int().describe("How many orders those rows make (rows sharing an order_ref are one order)."),
  batches: z.number().int().describe("How many queue messages the rows were sent in."),
});

const importStatusInput = z.strictObject(
  {
    import_id: z.uuid({ error: "import_id must be the import_id that bulk_import_orders returned." }).describe("The import_id bulk_import_orders returned."),
  },
  onlyThese("get_import_status", "only import_id"),
);
type ImportStatusInput = z.infer<typeof importStatusInput>;

const FAILURES_SHOWN = 10;

const importStatusOutput = z.object({
  import_id: z.string(),
  status: z.enum(["queued", "running", "done", "refused", "failed"]).describe("queued, running, done, refused (stopped; see reason) or failed (could not be queued; see reason)."),
  finished: z.boolean().describe("True when nothing more will happen to this import."),
  total_rows: z.number().int(),
  rows_imported: z.number().int(),
  rows_failed: z.number().int(),
  rows_not_processed: z.number().int().describe("Rows with no result yet, or never processed because the import stopped."),
  orders_imported: z.number().int(),
  reason: z.string().nullable().describe("Why the import stopped, for refused or failed."),
  failures: z.array(z.object({ row: z.number().int(), reason: z.string() })).describe(`The first ${FAILURES_SHOWN} failed rows (row numbers count the header as row 1).`),
  failure_kinds: z.array(z.object({ reason: z.string(), rows: z.number().int() })).describe("The most common kinds of failure, with how many rows each covers."),
  started_at: z.string(),
  finished_at: z.string().nullable(),
});

export function registerImportTools(server: McpServer, { tenant, call, confirm, database, userState, importQueue }: ToolDeps): void {
  server.registerTool(
    "bulk_import_orders",
    {
      scopeChallenge: scopeFor("bulk_import_orders"),
      title: "Bulk import orders",
      description: `Imports many orders from CSV text into the company this connection works in, in the background, and returns an import_id at once. Use it when the user has a file or a pasted list of past orders to load; for one order use create_order. The first line must be the header ${CSV_HEADER}. Customers and products must already exist. Bad rows don't stop the import: each is recorded with a reason. Check progress with get_import_status (it usually takes seconds to a minute). Only owners and admins may import. Each call starts a new import: don't repeat a call that succeeded. Imported orders can't be changed or deleted afterwards. ${CONFIRM_NOTE} ${RATE_LIMIT_NOTE}`,
      inputSchema: bulkImportInput,
      outputSchema: bulkImportOutput,
      annotations: STARTS_WORK,
    },
    recoverable(call, "bulk_import_orders", TRY_AGAIN, rateLimited({ userState, call }, async (args: BulkImportInput, ctx) => {
      const { csv } = args;
      // Checked here for a clear answer, and again by the consumer before
      // every batch, because the role may change while the import runs.
      if (!isAdmin(tenant)) {
        return toolError(
          "Forbidden (403): only an owner or admin of this company can bulk import orders, and you are a member. Calling again won't help: ask an admin, or add orders one at a time with create_order.",
        );
      }

      let batches;
      try {
        batches = batchOrders(readOrderCsv(csv));
      } catch (error) {
        if (error instanceof CsvShapeError) return toolError(error.message);
        throw error;
      }
      const rows = batches.reduce((n, batch) => n + batch.length, 0);
      const orders = new Set(batches.flatMap((batch) => batch.map((row) => row.cells[0] || `#${row.rowNo}`))).size;

      // The month's rows (step 20): no room means no question, and a large share
      // of them is part of what the person confirms.
      const share = await call.billing.quote("import_rows", rows);
      if (share.refusal) {
        call.note("plan_limit");
        return toolError(share.refusal);
      }

      const stop = await confirm(ctx, {
        tool: "bulk_import_orders",
        args,
        summary: `Import ${orders} order(s) from ${rows} CSV row(s) into this company, in the background. Good rows become orders at today's list prices, which can't be changed or deleted afterwards. Bad rows are skipped and listed.${share.warning ? ` ${share.warning}` : ""}`,
        word: "IMPORT",
      });
      if (stop) return stop;

      // Counted now, before anything is written. Two imports confirmed at the same
      // moment can't both have the last rows.
      const noRoom = await call.billing.take("import_rows", rows);
      if (noRoom) {
        call.note("plan_limit");
        return toolError(noRoom);
      }
      const { plan } = await call.billing.plan();

      // 1. The import record first, so the consumer always finds it.
      const importId = crypto.randomUUID();
      try {
        await database.forTenant(tenant, (query) => createImport(query, tenant.orgId, { importId, startedBy: tenant.userId, totalRows: rows, totalBatches: batches.length }), {
          write: true,
        });
      } catch (error) {
        await call.billing.giveBack("import_rows", rows);
        throw error;
      }

      // 2. Then the batches, each in the tenant envelope from this request's
      //    verified context. sendBatch takes at most 100 messages or 256 KB, so
      //    they go 20 at a time (20 x 50 rows stays well under 256 KB).
      const envelope = tenantEnvelope(tenant);
      const messages = batches.map((batch, index) => ({
        body: { v: 1, envelope, importId, plan, batchNo: index + 1, rows: batch } satisfies ImportMessage,
        contentType: "json" as const,
      }));
      let sent = 0;
      try {
        for (let i = 0; i < messages.length; i += 20) {
          const batch = messages.slice(i, i + 20);
          await traced("queue.send", { "messaging.destination.name": "order-imports", "messaging.batch.message_count": batch.length, "app.import_id": importId }, () => importQueue.sendBatch(batch));
          sent += Math.min(20, messages.length - i);
        }
      } catch (error) {
        // Some batches may already be on the queue. Marking the import failed
        // makes the consumer skip them, so a half-sent import writes nothing.
        console.error({ event: "import_send_failed", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, importId, sent, error: describeError(error) });
        await database.forTenant(tenant, (query) => setStatus(query, tenant.orgId, importId, "failed", "The rows could not be queued, so nothing was imported. Start the import again."), {
          write: true,
        });
        await call.billing.giveBack("import_rows", rows);
        return toolError(`The import could not be queued, so nothing was imported (import ${importId} is marked failed). ${TRY_AGAIN}`);
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Import ${importId} started: ${rows} row(s) making ${orders} order(s), sent in ${batches.length} batch(es). It runs in the background; call get_import_status with this import_id to see rows done, rows failed and why.`,
          },
        ],
        structuredContent: { import_id: importId, rows, orders, batches: batches.length },
      };
    })),
  );

  server.registerTool(
    "get_import_status",
    {
      scopeChallenge: scopeFor("get_import_status"),
      title: "Get import status",
      description: `Reports how a bulk import started by the signed-in user is going: rows imported, rows failed with reasons (the first ${FAILURES_SHOWN}, plus the most common kinds), and whether it is finished. Only the user's own imports in this company. Call it again after a few seconds while finished is false.`,
      inputSchema: importStatusInput,
      outputSchema: importStatusOutput,
      annotations: READ_ONLY,
    },
    recoverable(call, "get_import_status", TRY_AGAIN, async ({ import_id }: ImportStatusInput) => {
      const found = await database.forTenant(tenant, async (query) => {
        const summary = await readImportSummary(query, tenant.orgId, tenant.userId, import_id);
        if (!summary) return null;
        const failures = summary.rows_failed > 0 ? await readFailures(query, tenant.orgId, import_id, FAILURES_SHOWN) : { first: [], byReason: [] };
        return { summary, failures };
      });
      if (!found) {
        return toolError(`No import ${import_id} was found among your imports in this company. Check the import_id that bulk_import_orders returned.`);
      }
      const { summary: s, failures } = found;
      const finished = s.status === "done" || s.status === "refused" || s.status === "failed";
      const notProcessed = Math.max(0, s.total_rows - s.rows_imported - s.rows_failed);

      const lines = [
        `Import ${s.import_id}: ${s.status}${finished ? "" : " (not finished yet; check again in a few seconds)"}.`,
        `${s.rows_imported} of ${s.total_rows} row(s) imported as ${s.orders_imported} order(s); ${s.rows_failed} failed${notProcessed > 0 ? `; ${notProcessed} not processed` : ""}.`,
      ];
      if (s.reason) lines.push(`Reason: ${s.reason}`);
      if (failures.first.length > 0) {
        lines.push("Failed rows (the row number counts the header as row 1; reasons quote the file as data):");
        for (const f of failures.first) lines.push(`- row ${f.row}: ${f.reason}`);
        if (s.rows_failed > failures.first.length) lines.push(`…and ${s.rows_failed - failures.first.length} more failed row(s).`);
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: {
          import_id: s.import_id,
          status: s.status,
          finished,
          total_rows: s.total_rows,
          rows_imported: s.rows_imported,
          rows_failed: s.rows_failed,
          rows_not_processed: notProcessed,
          orders_imported: s.orders_imported,
          reason: s.reason,
          failures: failures.first,
          failure_kinds: failures.byReason.map((k) => ({ reason: k.reason.trim(), rows: k.rows })),
          started_at: s.created_at,
          finished_at: s.finished_at,
        },
      };
    }),
  );
}
