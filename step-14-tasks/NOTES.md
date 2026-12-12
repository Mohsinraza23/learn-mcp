Live `/mcp` URL: https://learn-mcp-step-14.mohsinrazaai90.workers.dev/mcp

# Step 14 notes: Long-Running Work with Tasks

**Done when:** `generate_sales_report` on the deployed server starts a Workflow run and returns an MCP task at once; `tasks/get` shows the month being read and then returns the saved report as the task's result; `tasks/cancel` terminates the Workflow run; a report of more than 12 months moves to `input_required`, states its size and waits for the starter's answer through `tasks/update`; a task whose starter was removed while it waited is cancelled with that reason; another company's task ID is refused; clients without Tasks still get their reports with the step 13 tools; the `TaskStatus` widget shows progress and then the report; all the tests pass; it is used in Claude; and the reflection is added.

## Resources

| Resource | Name |
| --- | --- |
| Cloudflare account | A second free account, for step 14 only (see Known limits) |
| Worker | `learn-mcp-step-14` (deployed 2026-12-12 UTC) |
| Workflow | `learn-mcp-step-14-sales-report`, class `SalesReportWorkflow`, binding `SALES_REPORT` |
| Queues | `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq` (step 12's imports, unchanged) |
| D1 (sign-in) | `learn-mcp-step-14-auth`, both auth migrations applied |
| KV (settings and playbook cache) | `learn-mcp-step-14-settings`, bound as `SETTINGS` |
| Hyperdrive | `learn-mcp-step-14-db` and `learn-mcp-step-14-enterprise-db`, as `stockroom_app`, caching disabled |
| Neon, development and tests | branch `step-08-dev` (tests make their own throwaway databases) |
| Neon, production | branch `step-14`, created from `step-10` |
| Neon migration | `db/migrations/0014_report_tasks.sql` (adds one table), applied to `neondb` and `stockroom_enterprise` on both branches |

`compatibility_date` is `2026-12-06`, the latest date the workerd that comes with wrangler 4.170.0 accepts. This step still uses `wrangler.jsonc` and `npx wrangler`, like my earlier steps.

**To run it:** `npm install`, copy `.env.example` to `.env` and `.dev.vars.example` to `.dev.vars` and fill them in, then `npm run dev`. `npm test` runs the tests, and `npm run deploy` deploys to the account in `wrangler.jsonc`.

## The task lifecycle

A normal tool call must finish inside one request. With the Tasks extension (`io.modelcontextprotocol/tasks`), the server answers the call with a task: an ID, a status and how often to check. The client then follows it:

| Method | What the client gets |
| --- | --- |
| `tools/call` | A task handle (`resultType: "task"`) instead of a result |
| `tasks/get` | The status, plus the result when it is completed, the error when it failed, or the question when it needs an answer |
| `tasks/update` | An acknowledgement; it carries the user's answer to the question |
| `tasks/cancel` | An acknowledgement; the next `tasks/get` shows the effect |

The client says on every request whether it supports Tasks, so the server checks each request and remembers nothing between them. A client that doesn't declare Tasks is never sent a task, and gets error `-32021` if it calls a `tasks/*` method.

## How a task maps to a Workflow run

**Task ID = `report_id` = Workflow instance ID.** One random UUID names all three, so nothing has to be looked up to get from one to another.

The status comes from the report's row in Neon, not from the Workflow engine. There are two reasons: the free plan forgets a finished run after 3 days, and the engine's "waiting" can't tell the size question from the wait for approval. The engine is asked only whether an unfinished run has crashed or been stopped.

| In Neon | Task status |
| --- | --- |
| `queued` or `running` | `working` |
| `running`, size question asked | `input_required` |
| Report saved, whatever happens to the approval later | `completed`, with the report as the result |
| `refused` before the report was saved (answered no, cancelled, not answered in time, or starter removed) | `cancelled`, with the reason |
| `failed` before the report was saved | `failed`, with a JSON-RPC error |

A task is complete when the report is **built**. Approving and publishing it is a separate decision that can take days, and a completed task may never change status again.

Both rows (`sales_reports` and `report_tasks`) are committed in one transaction before the handle is returned, so `tasks/get` always finds a task the client knows about. `ttlMs` is `null`, because the report stays in Neon.

## Progress

Each `read month YYYY-MM` step writes its name to the report's row before it reads. `tasks/get` turns that into a message such as "Reading 2026-03 (month 3 of 12)." So the progress is the Workflow's real position, not an estimate.

## Cancellation

`tasks/cancel` first marks the row as cancelled in Neon, then calls `terminate()` on the Workflow instance. The order matters: the step that saves the report only works on a row that is still running, so even if `terminate()` fails, no report can be saved after a cancel. Cancelling a finished task is acknowledged and changes nothing.

The starter can cancel their task, and so can an owner or admin of the same company.

## The question in `input_required`

A report of more than 12 months (the most is 24) asks before it is built:

1. The Workflow counts the orders in the period, and the task moves to `input_required`.
2. The client shows a form that states the size, for example "19 months (2025-06 to 2026-12) and 9 order(s)".
3. The Workflow waits in `step.waitForEvent` for up to 24 hours, using no CPU.
4. The client sends the answer with `tasks/update`, which passes it to that one run as an event.
5. Yes: the report is built. No, or no answer in 24 hours: the task is cancelled with the reason.

Only the person who started the task can answer, not even an admin. That is checked in `tasks/update` and again inside the Workflow.

### The removed-user rule

Up to a day can pass while the task waits, and the person may lose their place in the company in that time. So whatever wakes the run, it re-reads the starter's membership from D1 before doing anything else. If they are no longer a member, the task is cancelled with the reason "The person who started this report is no longer a member of this company", no sales are read, and the owner can see why.

- `remove_member` wakes the removed person's waiting tasks, so they are cancelled straight away.
- If someone is removed in another way, the 24-hour limit wakes the run, and the same check cancels it.
- If they said yes and were removed before the run acted on it, the yes no longer counts.
- The removed person's own calls get HTTP 403.

## Who can use a task ID

A task ID is not a permission. The company and role come from the verified token, and the row is read under row-level security. Another company, a colleague who didn't start the task, and a made-up ID all get the same answer, `-32602` "Task not found", so a guessed ID reveals nothing. See the step 14 entry in `TENANCY.md`.

## The fallback tools

`start_sales_report`, `get_report_status` and `approve_report` from step 13 still work. A client without Tasks can also call `generate_sales_report`: it gets an ordinary answer with a `report_id` to follow with `get_report_status`. If a large report needs confirming and the client can't show the form, the tool starts nothing and asks the model to check with the user, then call again with `confirm_large: true`.

## The TaskStatus widget

A React widget (`ui://stockroom/task-status.html`) that shows a progress bar of months read, and then the finished report: totals, revenue by month, and the top products and customers. It checks again by itself every 4 seconds while the report is being built, for about 4 minutes at most, and has a **Check again** button.

It belongs to `get_report_status`, not to `generate_sales_report`, because claude.ai doesn't use Tasks for a tool that has a widget.

## Client support (checked 2026-12-12)

| Client | Tasks support | What I did |
| --- | --- | --- |
| Claude | Generally available on Pro since November 24, 2026 (also Max and Ultra; still rolling out to Team and Enterprise). Works in normal chats, not in project threads | Tested in a normal claude.ai chat |
| ChatGPT | The cell is blank in the matrix, and I found no announcement | Not tested (see Known limits). Until it supports Tasks, it uses the fallback tools |

The Tasks cells of the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) were blank for both Claude and ChatGPT, so the Claude status comes from Anthropic's announcement and from my own test.

**What I tested in Claude:**

1. **January to December 2026:** ran as a task in the background. The status card showed the report, I approved it, and it was published. The saved report has 9 orders and revenue of 460.25, the same as the seeded data.
2. **June 2025 to December 2026:** asked me to confirm 19 months. I said no, and it ended as `refused` with the reason that the person who started it chose not to build it. Nothing was built, and the first report stayed published.

Both were checked in Neon afterwards. The second test is an answer to the question (`tasks/update`), not a `tasks/cancel` call. `tasks/cancel` itself is covered by the automated tests, not by a live test.

## Tests

`test/report-tasks.test.ts` has 20 tests, run through the whole Worker with real tokens, real local Workflow runs and a real Neon test database. They include:

- **Tenant isolation:** another company's task ID is refused on `tasks/get`, `tasks/update` and `tasks/cancel`, exactly like an ID that doesn't exist.
- **Cancelling:** the Workflow run ends as `terminated` and no report is saved.
- **Starter removed while the task waits in `input_required`,** three ways: removed with `remove_member` before answering, removed after saying yes but before the run acts on it, and removed with nothing to wake the run until its time limit.
- **The question:** yes, no, declined, not answered in time, a wrong key, a badly written answer, and an answer that arrives too late.
- **Clients without Tasks,** progress messages, a failed step, and a forged answer naming someone else.

**Results (2026-12-12), run file by file against step-08-dev:** all 35 Worker test files pass (504 tests), and the 21 widget tests pass. Two files needed a second run:

- `test/tenancy/skills.test.ts` failed on a dropped Neon connection and passed when rerun unchanged.
- `test/sales.test.ts` had one test that makes 16 database calls in a row and passed its 30-second limit on a slow connection. I raised that one test's limit to 90 seconds and left its checks unchanged.

## Changes I made, and why

- **A second Cloudflare account.** Step 14 needs its own D1 database, and my first account already has the 10 the free plan allows. Sharing step 13's database isn't safe: Better Auth encrypts the sign-in keys in D1 with each Worker's own secret, so step 14 could not read step 13's keys, and the same company would share rows between the two steps. The account ID is in `wrangler.jsonc` and its API token is in the git-ignored `.env`, so only commands run in this folder use the new account.
- **Its own Neon branch and Hyperdrive configs.** Steps 11 to 13 share step 10's. The new account has room for its own, so step 14 no longer shares a production database.
- **A guard on the database scripts.** They refuse to run if `STEP14_DATABASE_URL` points at an earlier step's branch. It stopped me twice when the wrong string was in the file, before anything was changed.
- **A start and end month instead of a year.** A report of one calendar year can never be longer than a year, so the size question would never have been asked.
- **A maximum of 24 months,** so adding the months up stays inside the free plan's 10 ms of CPU per step.
- **One new table and no changes to old ones.** Migration 0014 only adds `report_tasks`. `sales_reports` has no "cancelled" status, so a cancelled report is stored as `refused` with its reason, and `report_tasks.cancelled_at` marks it as cancelled.
- **`generate_sales_report` has no output schema,** unlike the other tools. The SDK checks every answer against that schema, and a task handle would fail the check.
- **`remove_member` wakes waiting tasks,** so a removed person's task ends at once instead of after 24 hours.
- **Existing tests updated** for the new table, tool and widget (17 → 18 business tables).

## Known limits

- **ChatGPT skipped:** my ChatGPT plan does not allow custom MCP servers, so step 14 was not tested there and there is no `chatgpt.png`.
- **Step 14 runs in a second free Cloudflare account,** because the first one hit the free plan's limit of 10 D1 databases. Accounts from earlier steps don't exist here, so signing in to step 14 needs a new sign-up.
- **Unused leftovers in the old account:** the KV namespace `learn-mcp-step-14-settings` and the queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`. They were created before I moved to the second account, and nothing uses them.
- **`tasks/cancel` was not tested live in Claude,** only in the automated tests (see Client support).
- **One open report per year:** a report that is waiting for approval blocks another one ending in the same year until it is approved or 7 days pass.
- **With little data, progress is too quick to see.** My demo company has 9 orders, so a one-year report is built in seconds.
- **The finished task says the report is built, not published.** Use `get_report_status` to see whether it has been approved.
- **Separation of duties is not enforced,** as in step 13: an admin may approve a report they started themselves.

## Screenshots

- `claude.png`: the January to December 2026 report run as a task, shown in the status card, approved and published.
- `claude-cancel.png`: the June 2025 to December 2026 report asking to confirm 19 months, and ending as refused after I said no.
- No `chatgpt.png` (see Known limits).

## Reflection
1. What I learned: the Tasks extension gives a long job a standard handle the client can track, while the Workflow does the real work, and a task can pause to ask the user before a big report runs.
2. What was hard: the first Cloudflare account hit its limit of 10 D1 databases. I got past it by deploying step 14 to a second free account with its own token kept in a git-ignored file.
3. What I will learn next: events (step 15), and recording my defence videos.