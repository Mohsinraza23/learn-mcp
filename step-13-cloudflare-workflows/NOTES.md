Live `/mcp` URL: https://learn-mcp-step-13.mr934586.workers.dev/mcp

# Step 13 notes: Durable Jobs with Cloudflare Workflows

**Done when:** the deployed server builds a year-end sales report as a `generate_sales_report` Workflow run: `start_sales_report` answers at once with a report ID; the run reads the year from Neon one month per step, saves the report, then waits for an owner or admin to approve it with `step.waitForEvent`; `approve_report` sends that event; right before publishing, the run re-checks that the approver is still an owner or admin and the starter still a member, and refuses otherwise; `get_report_status` shows the step in progress, any error and a summary; every run carries the tenant envelope and the tools refuse another company's reports; all the tests pass, including the demotion-between-approval-and-publish test; it is used in Claude; and the reflection is added.

## Resources

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-13` (deployed version: `9dbcc920-9ccd-4f3b-9134-8acbd59a7718`, 2026-12-12) |
| Workflow | `learn-mcp-step-13-sales-report`, class `SalesReportWorkflow`, binding `SALES_REPORT`, in the same Worker |
| Queues | `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` (step 12's imports, unchanged) |
| D1 (sign-in) | `learn-mcp-step-13-auth`, both auth migrations applied |
| KV (settings and playbook cache) | `learn-mcp-step-13-settings`, bound as `SETTINGS` |
| Durable Object | `UserState` from step 11, unchanged |
| Neon, development and tests | branch `step-08-dev` (tests make their own throwaway databases) |
| Neon, production | the **step-10** branch, through step 10's Hyperdrive configs (see Known limits) |
| Neon migration | `db/migrations/0013_sales_reports.sql` (adds one table), applied to `neondb` and `stockroom_enterprise` on both `step-08-dev` and `step-10` |

`compatibility_date` is `2026-12-06`, not the step's UTC date: the workerd that comes with wrangler 4.170.0 (1.20261129.1) refuses later dates. This repo still uses `wrangler.jsonc` and `npx wrangler`, so the Workflow is declared in the `workflows` array of `wrangler.jsonc` (the README's `exports.workflow` and `bindings.workflow` are the `cloudflare.config.ts` way to say the same thing).

Workflows are available on the Workers Free plan, which this account is on. The limits that shaped the design: 10 ms of CPU per step, 3,000 steps a day, 1,024 steps per Workflow, 100 concurrent instances (a waiting run doesn't count), and finished runs kept for 3 days.

## Durable execution, in plain words

- **Durable execution:** the job is a list of named steps, and the engine saves what each step returns. If the Worker crashes, is redeployed or is put to sleep, the run starts again from the top, but each finished step hands back its saved result instead of running again. Code outside a step may run twice and its variables are lost, so every read and write is inside a step.
- **Steps:** each `step.do()` has a fixed name, which is how its saved result is found, so a name never depends on the time or on randomness. A step's result must be plain data under 1 MiB.
- **Retries:** a step that throws is tried again. Every step here gets 3 retries starting 5 seconds apart and doubling, with 2 minutes per try.
- **`step.sleep`:** pauses the run for a set time, using no CPU. This report doesn't need one: retries already wait between tries, and the approval is a `waitForEvent`.
- **`step.waitForEvent`:** pauses until someone sends an event of a given type, or until the timeout passes.

## The Workflow's steps

| Step | What it does | What it saves | Why it is safe to retry |
| --- | --- | --- | --- |
| `check starter` | Re-reads the starter's membership; queued → running, or refused if they were removed | `{ status }` | The update moves the row only *from* `queued`, so a repeat moves nothing |
| `read month 2026-01` … `2026-12` | One month of sales: totals, and revenue by product and by customer, summed by Postgres. Sets `current_step` | That month's totals, a few KB (at most 1,000 products and customers each) | It only reads, plus setting `current_step` while running |
| `save report` | Adds the 12 months up, saves the report in `sales_reports.report`; running → awaiting_approval | `{ saved, revenue, orders }` (the report itself is in Neon) | One update of the same row with the same report, from `running` or `awaiting_approval` |
| `wait for approval` | `step.waitForEvent("report-approved")`, timeout 7 days | The event: `{ approverUserId, requestId }` | A wait has nothing to repeat |
| `publish` | Re-reads the approver's and the starter's roles; awaiting_approval → published, or refused with a reason | `{ status, reason? }` | Moves the row only *from* `awaiting_approval`; a repeat reads back what the first try decided |
| `mark expired`, `mark failed` | No approval in 7 days, or a step failed after its retries | — | Move only from an unfinished status |

Each step is one Neon transaction through the tenant router, so a try that fails part-way leaves nothing behind. The money is kept in whole cents, so a step's result is plain numbers.

**What happens while it waits.** At `wait for approval` the instance is suspended. The engine keeps its saved step results, but it holds no Worker, memory or CPU, and on the free plan it doesn't count toward the 100 concurrent instances. When `approve_report` sends the event, or 7 days pass, the engine starts `run()` again, replays every saved step from its stored result, and goes on to `publish`. (The local engine in tests reports such a run as `running`; Cloudflare's reports `waiting`.)

## The tools

| Tool | Who | Annotations | What it does |
| --- | --- | --- | --- |
| `start_sales_report({ year })` | Any member | not read-only, not idempotent | Inserts the report row (`queued`), then `SALES_REPORT.create({ id: report_id, params })` with the tenant envelope. Answers at once. If the company already has an unfinished report for that year, it returns that one (a partial unique index allows only one). If the run can't be created, the row is marked `failed` |
| `get_report_status({ report_id })` | Any member of the company | read-only, idempotent | Reads the row through the tenant router (another company's ID reads as "not found"), adds the engine's error while the run is going, and returns a summary once the report is built |
| `approve_report({ report_id })` | Owners and admins | not read-only, idempotent | Only for a report `awaiting_approval`; sends `report-approved` with the approver's user ID to that one run |

The Workflow's params are `{ v: 1, envelope: { orgId, userId, requestId }, reportId, year }`, checked with Zod when the run starts. No tool takes a company or user ID.

## Changes I made, and why

- **`src/authority.ts`:** `currentRole()` and `routedTenant()` moved out of `src/imports/consumer.ts`, so the queue consumer and the Workflow re-check authority with the same code.
- **One table, no changes to old ones:** migration 0013 only adds `sales_reports`, because steps 10 to 12 share the step-10 branch.
- **Approvers:** an admin may approve a report they started themselves (see Known limits).
- **Existing tests updated for the new table and tools:** the table lists in `isolation-gaps`, `roles`, `tenant-router`, `data-matrix` and the cross-tenant suite (16 → 17 business tables), the tool lists in `tools`, `data-matrix` and the cross-tenant suite, and the seed adds a published report so every table has rows for the positive controls. `scripts/demo-data.ts` removes a company's reports too.

## Tests

`test/reports.test.ts`, run against real local Workflow instances with `introspectWorkflow()`:

1. **The whole run:** builds the year, waits, an owner approves, and it is published; the summary matches the tables; a second approval changes nothing.
2. **Approver demoted between approval and publish:** an admin approves, then is demoted to member. The first publish try is made to fail, so the real publish runs on the retry 5 seconds later, after the demotion. The run ends `refused` ("no longer an owner or admin … (now member)") and `published_at` stays empty.
3. **Starter removed between approval and publish:** the same, with the starter removed from the company; refused.
4. **A failed step is retried:** `read month 2026-03` fails twice, the third try succeeds, and March's totals and the year's totals are right.
5. **Approval times out:** `forceEventTimeout`; the run ends `expired` with a reason.
6. **Tenant isolation:** another company's owner gets "not found" from `get_report_status` and `approve_report`; a forged run whose envelope names the other company stops at `check starter` and leaves the report alone.
7. **Only admins approve:** a member's `approve_report` is refused with a 403 and sends nothing; the owner's later approval is the one that publishes it.

**Suite results (2026-12-12), run file by file against step-08-dev:** all 34 Worker test files pass, 483 tests including the 7 new ones in `test/reports.test.ts`, and the 13 widget tests pass. `test/flat-sales.test.ts` and `test/orders.test.ts` first failed on dropped Neon connections (`timeout expired`, `Connection terminated unexpectedly`) and passed when rerun unchanged. Two real failures were fixed: `test/isolation-gaps.test.ts` still expected 16 business tables (now 17), and `test/tools.test.ts` expected every write but `bulk_import_orders` to be idempotent, which `start_sales_report` is not. Both typechecks pass.

## Client support

- **Claude (claude.ai, 2026-12-12), passed.** Signed in on the deployed server with my own account; my company was seeded from Harbor (9 sales, 13 lines, 11 spreadsheet rows). I asked Claude to start the 2026 report, checked its status until it was `awaiting_approval`, approved it, and it was `published`. The summary matched the seeded data both before and after approval: revenue 460.25 from 9 orders and 38 units, best month July 2026, top product Copy paper A4 (box) with 312.00, top customer Bilal Ahmed with 167.50. Report ID `4d5074ee-c77b-4316-90b4-446a3609d916`.
  - The first `start_sales_report` call came back as failed with a gateway error. Claude retried, and because a second start for a year that already has an open report returns that report, the retry gave one report, not two. Checked in Neon afterwards: my company has exactly one 2026 report, `published`, started and approved by me (allowed, see Known limits).
  - Started on 12 December, the 2026 report counts orders up to that day only; Claude said so on its own.
- **ChatGPT:** not tested (see Known limits).

## Known limits

- **Separation of duties is not enforced.** An admin may approve a report they started themselves. A production client may want the approver to be someone other than the starter; that would be one more check in `approve_report` and in the `publish` step.
- **Step 13 shares step 10's Hyperdrive configs and database.** The Cloudflare free plan allows 10 Hyperdrive configs per account and only one slot is left, so the step 13 Worker uses `learn-mcp-step-10-db` and `learn-mcp-step-10-enterprise-db`, and so the step-10 Neon branch. Migration 0013 only adds a table, so steps 10 to 12 keep working.
- **Steps 10 to 12's `db:status` and `db:migrate` scripts now report 0013 as unknown** on the step-10 branch, because their folders don't have the file. Their deployed Workers are unaffected.
- **Free-plan limits:** 10 ms of CPU per step, so the totals are computed by Postgres, not in the Worker; 3,000 steps a day, and one report uses about 16, so about 180 reports a day; finished runs are kept for 3 days, after which `get_report_status` still answers from Neon but without the engine's error.
- **Very large months:** a month with more than 1,000 products or customers keeps the biggest 1,000, and the report says `partial: true`. The totals are always complete.
- **ChatGPT skipped:** my ChatGPT plan does not allow custom MCP servers, so step 13 was not tested there and there is no `chatgpt.png`.

## Screenshots

- `claude.png`: the 2026 report started and checked until it is built and waiting for approval, with its summary and report ID.
- `claude-aprove.png`: the report approved and published, and a later status check confirming it is published.
- No `chatgpt.png` (see Known limits).

## Reflection
1. What I learned: a Workflow runs a long job as named, saved steps, so it survives crashes and retries, and it can wait days for an approval without using CPU.
2. What was hard: keeping the approval safe if the approver loses their role, and test runs cut off by sleep and network drops. I got past it by re-checking roles right before publishing and rerunning only the files that had not finished.
3. What I will learn next: long-running work with MCP Tasks (step 14), and recording my defence videos.