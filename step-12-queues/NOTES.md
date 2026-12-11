Live `/mcp` URL: https://learn-mcp-step-12.mr934586.workers.dev/mcp

# Step 12 notes: Background Work with Queues

**Done when:** the deployed server takes a CSV of orders through `bulk_import_orders`, answers at once with an import ID, and puts the rows on a Cloudflare queue in batches; the same Worker consumes those batches in the background, writes good orders to Neon, records every bad row with a reason, retries only real failures and sends messages that keep failing to a dead-letter queue; every message carries the tenant envelope, and the consumer re-checks the user's membership and role before every batch, so a removed or demoted user's remaining batches are refused; `get_import_status` reports progress and failed rows to the model; it is used in Claude; all the tests pass, including the cross-tenant suite and the mid-import removal test; and the reflection is added.

## Resources

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-12` (deployed version `d0aee8a1`) |
| Queue | `learn-mcp-step-12-order-imports`, producer binding `IMPORT_QUEUE`, consumed by the same Worker |
| Dead-letter queue | `learn-mcp-step-12-order-imports-dlq`, also consumed by the same Worker |
| D1 (sign-in) | `learn-mcp-step-12-auth`, both auth migrations applied |
| KV (settings and playbook cache) | `learn-mcp-step-12-settings`, bound as `SETTINGS` |
| Durable Object | `UserState` from step 11 (drafts and the write rate limit), unchanged |
| Neon, development and tests | branch `step-08-dev` (tests make their own throwaway databases) |
| Neon, production | the **step-10** branch, through step 10's Hyperdrive configs (see Known limits) |
| Neon migration | `db/migrations/0012_order_imports.sql`, applied to `neondb` and `stockroom_enterprise` on both `step-08-dev` and `step-10` |

`compatibility_date` is `2026-12-06`, not the step's UTC date (2026-12-11): the workerd that comes with wrangler 4.170.0 refuses later dates. This repo still uses `wrangler.jsonc` and `npx wrangler`, so the README's `cf` commands were run as their Wrangler equivalents (`wrangler queues create`, `wrangler d1 migrations apply`, `wrangler deploy`).

My company on the deployed server (shared tier, I am its owner) holds a copy of Harbor Street Supplies, seeded with `npm run db:seed:step12`: 3 categories, 4 customers, 4 products, 9 sales, 13 lines, 3 policy documents with 16 passages, its settings and its playbook. `/mcp` answers `401` with a `WWW-Authenticate` header when there is no token.

## The queue and the dead-letter queue

Both are set up in `wrangler.jsonc`. One Worker is the producer and the consumer of both queues, because the queue work is part of the MCP server.

**Main queue consumer:**

| Setting | Value | Why |
| --- | --- | --- |
| `max_batch_size` | 5 | Up to 5 messages per call to `queue()`. Each message holds up to 50 rows, so one call handles at most 250 rows and stays well inside a Worker's time and memory |
| `max_batch_timeout` | 5 seconds | A small import doesn't wait for a full batch of 5 messages; whatever has arrived is delivered after 5 seconds |
| `max_retries` | 3 | A message is tried at most 4 times. Retries are only for server problems (a database timeout); a bad row never uses a retry, because it is recorded as failed and the message is acked |
| `retry_delay` | 30 seconds | The default wait before a retry. The consumer sets its own back-off per message: 30, 60, 120 seconds and so on, up to 10 minutes, so a struggling database gets time to recover |
| `dead_letter_queue` | `learn-mcp-step-12-order-imports-dlq` | A message that runs out of retries is moved there instead of being deleted, so its rows are never lost without a trace |
| `max_concurrency` | 2 | At most two consumer copies at once. This protects the free Neon compute from many parallel writers. The Queues docs suggest leaving it unset so Cloudflare can scale up; a paid database would let me raise or remove it |

**Dead-letter queue consumer:** `max_batch_size` 10, `max_batch_timeout` 5 seconds, `max_retries` 3. It marks every row of a lost batch that has no result yet as failed, with a reason that says the problem was on the server, not in the row, and to import the row again, then finishes the import, so `get_import_status` still ends at `done` and the model can tell the user what to re-import. Without a consumer, dead letters would just expire after the free plan's 24-hour retention.

Queues work on the free plan: 10,000 operations a day, which is plenty here (a 2,000-row import is 40 messages, each written, read and acked).

## The message shape and the tenant envelope

`bulk_import_orders` (owners and admins only) checks the file before anything is queued: the header `order_ref,sale_date,customer_email,product,quantity`, at most 200,000 characters and 2,000 rows, at most 50 lines per order. It records the import in the `imports` table first, then sends the batches 20 messages at a time with `sendBatch`, and answers with `{ import_id, rows, orders, batches }`. If sending fails, the import is marked `failed` and the tool returns a clear error.

Each message is checked against a strict Zod schema (`src/imports/messages.ts`):

```json
{
  "v": 1,
  "envelope": { "orgId": "…", "userId": "…", "requestId": "…" },
  "importId": "uuid",
  "batchNo": 1,
  "rows": [{ "rowNo": 2, "cells": ["IMP-2001", "2026-09-01", "…", "Stapler", "3"] }]
}
```

- **The envelope** comes from the request's tenant context (the verified token and a fresh D1 check), never from tool input. The consumer uses `orgId` to open a tenant transaction through the step 7 tenant router, so row-level security limits every write to that company.
- **Whole orders stay together:** rows are grouped by `order_ref` and whole orders are packed into batches of at most 50 rows, so an order is never split across two messages (and so never half-imported).
- **Row numbers** match the spreadsheet (the header is row 1), so a failed row can be found in the file.
- **No row values in logs:** the consumer logs only IDs, counts and outcomes.

## How the consumer stays idempotent

Delivery is at least once, so the same message can arrive twice. `processImportMessage` in `src/imports/consumer.ts`:

1. Opens one transaction for the message in the envelope's company and locks the import row (`SELECT … FOR UPDATE`), so two batches of one import run one after the other.
2. Checks the import exists for this company and was started by the envelope's user; otherwise the message is acked as `unknown_import`. A finished or refused import is acked as `already_finished`.
3. Skips every order that already has row results for this import. The key is `(org_id, import_id, row_no)` in `import_rows`, and results are inserted with `ON CONFLICT DO NOTHING`.
4. Writes each remaining order inside a savepoint with the existing `createOrder` logic, and records its rows' results in the **same transaction**. The order and its results commit together or not at all, so a retry after a crash finds either both or neither.
5. Marks the import `done` once every row has a result.

`test/imports.test.ts` delivers the same message twice: the second delivery skips every row, and the order and row counts stay the same.

## Re-checking authority mid-import

Before every batch, the consumer reads the user's **current** membership and role from D1 (`member` table) and the company's routing (`tenants` table), never the role from when the import started. If the user is no longer a member, or no longer an owner or admin, the import is marked `refused` with a clear reason, nothing more is written, and the message is acked.

**The remove-user test** (`removes the user mid-import: batch 1 is written, the remaining batches are refused`): a 150-row import makes 3 batches.

- Batch 1 is processed: 50 orders written.
- The user is removed from the company.
- Batch 2 is refused with: "Stopped at batch 2 of 3: the person who started this import is no longer a member of this company, so the remaining rows were not imported."
- Batch 3 is acked as `already_finished` and writes nothing.
- Result: exactly 50 orders and 50 row results, the import's status is `refused`. **Passes.**

A second test demotes the user to `member` after batch 1: batch 2 is refused with "no longer an owner or admin", and again only 50 orders exist. **Passes.**

## Which errors retry and which don't

| Error | What happens | Why |
| --- | --- | --- |
| A bad row (unknown customer or product, date that doesn't exist, quantity under 1, order number already used) | Recorded as a failed row with a reason; the message is acked | Retrying can't fix the data. Every row of an order with a bad row fails, naming the bad row, so an order is never half-imported |
| A message that doesn't match the schema | Acked and logged as malformed | It would fail the same way every time |
| An unknown import, another company's import, or another user's | Acked, nothing written | Never act on an envelope that doesn't match the import record |
| The import is already done or refused | Acked as `already_finished` | Later batches of a refused import must stay refused |
| The user was removed or demoted | Import refused with a reason, acked | Authority is gone; retrying won't bring it back |
| D1 or Neon failure, timeout, routing error, any unexpected error | `retry()` with back-off (30 s, 60 s, 120 s, up to 10 minutes) | These are temporary; the transaction rolled back, so the retry starts clean |
| Still failing after 3 retries | Moved to the dead-letter queue; its rows are marked failed and the import finishes | The user learns which rows to import again instead of waiting forever |

`get_import_status` (read-only, idempotent) shows only the caller's own imports in their company. It returns the status, whether it's finished, the counts, rows not yet processed, the reason it stopped (if it did), the first 10 failed rows and the five most common kinds of failure. Another user's or another company's import reads exactly like one that doesn't exist.

## Looking ahead: file uploads

In this step the CSV travels as text inside the tool call, so it passes through the model's context and has to stay small (200,000 characters, 2,000 rows). Once clients support MCP's File Uploads extension, `bulk_import_orders` would change like this:

1. **Ask for an upload target.** The tool (or the extension's upload step) creates the import record and returns a short-lived pre-signed URL for Cloudflare R2, under a key built with the tenant helper from the verified token: `org:<orgId>:imports:<importId>.csv`. The key never comes from tool input, so a user can only upload into their own company's space.
2. **The client uploads directly.** The file goes over HTTPS straight to R2, so the bytes never pass through the model, and the limit can rise to tens of thousands of rows.
3. **Start the import by ID.** The tool takes only the `import_id`. The Worker checks the import belongs to the caller's company and user, reads the object from R2 (refusing a key outside `org:<orgId>:`), checks the header and size, and queues the batches exactly as now. The consumer, the envelope and the authority checks stay the same.
4. **Clean up.** An R2 lifecycle rule deletes uploaded files after a few days, and a file over the size limit is refused before anything is queued.

## Tests

New files:

- `test/imports-csv.test.ts` (22 tests): CSV parsing with quotes and CRLF, the header check, the size limits, batching whole orders, row checks and the message schema.
- `test/imports.test.ts` (14 tests): good and bad rows, a duplicate order number, double delivery, removal and demotion mid-import, a message naming another company or another user, status for another company's import, a malformed message, a database failure retried with back-off, the dead-letter queue, a member refused, a wrong header, and one import end to end through the real local queue.

The tests that list every tool, table or permission were updated on purpose, so the new tools and tables can't skip them: data matrix, tools, cross-tenant, tenant router, isolation gaps and roles (16 tables now).

**Results:** every test file passes, and the typecheck passes. The suite was run in batches and then file by file, because my hotspot kept dropping Neon connections (`ENOTFOUND`, "Connection terminated unexpectedly"). Files that failed only on a dropped connection passed when rerun on their own. `sales.test.ts` needs a longer timeout (`--testTimeout 120000`) on this connection, because one test makes 16 tool calls in a row. There was no single clean run of the whole suite in one go.

**Tenant isolation:** every queue message carries the tenant envelope; the consumer re-checks it against the import record and D1 before writing; a message naming company B with company A's import ID writes nothing anywhere; and the cross-tenant suite covers `bulk_import_orders` and `get_import_status` in both directions.

## Changes I made, and why

- **Migration 0012 only adds tables** (`imports` and `import_rows`, with forced row-level security and grants for `stockroom_app`, no `TRUNCATE`). Step 12 shares step 10's database, so changing or dropping anything would break steps 10 and 11 while they are graded.
- **Only owners and admins may import**, checked when the tool is called and again before every batch. An import writes many orders at once, so it needs more trust than `create_order`.
- **Whole orders in one message, one transaction per message.** An order and its row results commit together, which is what makes redelivery safe.
- **The consumer writes through the tenant router with `forTenant(…, { write: true })`**, not the read-only helper, so every write runs under row-level security for the envelope's company.
- **`isRealDate` in `src/sales/schema.ts` is now exported**, so the import checks dates exactly as `create_order` does.
- **`db:seed:step12 --remove` deletes the company's imports first**, so removing a demo copy still works now that imports reference the company.
- **`sample-import.csv`** has five good orders and seven deliberately bad rows, to test the failure reporting in Claude.

## Client support

- **Claude:** works. The sample CSV was imported through the queue on the deployed server and finished as `done` in about 15 seconds: 6 rows imported as 5 orders, and 7 rows failed with clear reasons.
- **ChatGPT:** not tested (see Known limits).

## Known limits

- **ChatGPT skipped:** my ChatGPT plan does not allow custom MCP servers, so step 12 was not tested there and there is no `chatgpt.png`.
- **Step 12 shares step 10's Hyperdrive configs and database.** The Cloudflare free plan allows 10 Hyperdrive configs per account and only one slot is left, so the step 12 Worker uses `learn-mcp-step-10-db` and `learn-mcp-step-10-enterprise-db`, and so the step-10 Neon branch. Migration 0012 only adds tables, so steps 10 and 11 keep working. Step 12's companies come from its own D1, so their `org_id`s are new, and forced row-level security keeps their rows apart from the other steps'.
- **Steps 10 and 11's `db:status` and `db:migrate` scripts now report 0012 as unknown** on the step-10 branch ("0012 has run but its file is missing"), because their folders don't have the file. Their deployed Workers are unaffected, since the Workers never run migrations.
- **The full suite passed file by file**, not in one run, because the hotspot dropped connections (see Tests).
- **The CSV passes through the model's context**, so imports are limited to 200,000 characters and 2,000 rows until clients support file uploads (see above).

## Screenshots

- `claude.png`: the result of importing `sample-import.csv` in Claude through `bulk_import_orders`: rows 2 to 6 and 14 imported (5 orders), and each of the 7 failed rows with its reason; the import went from queued to done in about 15 seconds.

## Reflection
1. What I learned: a queue lets a tool answer at once while a consumer does the slow work in batches; because delivery is at least once, every write must be keyed so a repeat changes nothing.
2. What was hard: keeping imports safe when a user is removed mid-way and when the network dropped. I got past it by re-checking membership before every batch and rerunning failed test files one by one.
3. What I will learn next: durable jobs with Cloudflare Workflows (step 13), and recording my defence videos.