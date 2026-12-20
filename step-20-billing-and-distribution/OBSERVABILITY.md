# Observability: where to look when something breaks

Three records say what this server did. They answer different questions.

| Record | Where | Kept | Answers |
| --- | --- | --- | --- |
| **Logs** | Cloudflare dashboard: **Workers & Pages**, `learn-mcp-step-17`, **Observability** | up to 7 days | What happened to this call, message or report? |
| **Traces** | The same page, **Traces** | 7 days | Where did the time go? |
| **Audit log** | The `audit_log` table in Neon, read with the `list_audit_log` tool | until deleted | Who did what in this company? For the company's admins, not for debugging. |

Logs and traces are turned on in `cloudflare.config.ts` under `observability`, and every request is kept (a sampling rate of 1). To watch logs live, run this in the step folder:

```powershell
npx cf observability tail --worker learn-mcp-step-20
```

`npx cf o11y telemetry query` reads the same stored events from the command line (step 19 runs on the Cloudflare CLI, `cf`).

## Start here

1. **Get the request ID.** Filter the logs by `orgId` and `userId` around the time of the report. Every line has a `requestId`.
2. **Filter by that `requestId` alone.** One tool call, its queue messages and its report steps all carry the same one, even days apart.
3. **Read `outcome`, then `error.kind`.** The tables below say what each means.
4. **Slow, not broken?** Open the trace and find the widest span.

## What went wrong, and where it shows

| Someone says | Look for | Usually means |
| --- | --- | --- |
| "Claude says the server had a problem" | `event = tool_call`, `outcome = failed` | `error.kind` says which kind. `DatabaseTimeoutError`: Neon was asleep or unreachable. With an `error.code`: Postgres refused the SQL (look the code up in the Postgres docs). |
| "Claude can't call the tool at all" | `event = tool_call`, `outcome = rejected` | `missing_scope`: the person didn't grant it, so reconnect. `invalid_request`: Claude's arguments didn't fit the schema. Many of these for one tool mean its description or schema is unclear: an eval to add. |
| "It says I'm not allowed" | `outcome = refused` | The tool said no: a role, a limit, an unknown customer. The reason is in the answer Claude got, not in the log. |
| "Nothing works, for anyone" | `Resolving the tenant failed` | D1 didn't answer, so every call gets a 503. Check [Cloudflare's status page](https://www.cloudflarestatus.com). |
| "I have to sign in again and again" | `/api/auth/` and `/mcp` requests in **Traces** with status 401 or 500 | 500 everywhere right after a deploy: `BETTER_AUTH_SECRET` is not set. |
| "My import is stuck" | `event = import_batch`, then `import_dead_letter`, with its `importId` | `retry` lines: the database failed and the batch comes back by itself. `import_dead_letter`: it gave up, and those rows are marked failed. No lines at all: see `import_send_failed`. |
| "My report never finished" | `event = report_step`, with its `reportId` | The last line's `step` is where it stopped. The same step twice is a retry. `report_start_failed`: the Workflow never began. The Workflows page of the dashboard shows the run itself. |
| "The webhook never arrived" | `event = event_message`, with the `eventId` | `retry`: the receiver didn't answer well. `abandoned`: five tries failed. `not_a_member`: the subscriber has left the company. `gave_up`: our side failed; the hourly `events_sweep` publishes it again. |
| "It says too many requests" | `event = rate_limited` | Over 120 requests in a minute from one person. |
| "Who changed this?" | `list_audit_log` in Claude | Logs are gone after a week. The audit log is not. |

## The log lines

Every tool call writes exactly one line, also when it was turned away before its code ran:

```json
{ "event": "tool_call", "requestId": "…", "orgId": "…", "userId": "…", "tool": "list_orders", "outcome": "ok", "durationMs": 212 }
```

| `outcome` | Meaning | `error.kind` |
| --- | --- | --- |
| `ok` | It answered | |
| `asked` | It only asked the person to confirm; nothing has changed | |
| `refused` | It answered with an error Claude can act on | |
| `rejected` | The call never reached the tool | `missing_scope` or `invalid_request` |
| `failed` | Something broke | the error's class, with Postgres's code, table and constraint if it has them |

Other lines use the same names: `import_batch`, `import_dead_letter`, `event_message`, `events_sweep` and `report_step` for background work; `task_call`, `events_call` and `skills_call` for the three extensions; `rate_limited`, `scope_refused`, `confirmation_refused` and `audit_failed` for what their names say.

Step 20 adds `stripe_webhook` (`stripeEvent`, `type`, and `outcome`: `applied`, `duplicate`, `older`, `bad_signature`, `unknown_company` and so on) and `plans_page_failed`. When Stripe refuses a request, `error` on `plans_page_failed` or on `upgrade_plan`'s `tool_call` line holds Stripe's `status`, `type`, `code`, `param` and `message`, with anything that looks like a key, an ID or an email replaced by `[hidden]`. A company at its monthly limit shows as `tool_call` with `refused`, and as `plan_limit` in the audit log.

Many `bad_signature` lines mean the signing secret is wrong, and payments are not arriving.

`audit_failed` deserves an alert: an action happened and its audit row was lost.

## The spans

Cloudflare makes spans by itself for requests, D1, KV, Durable Objects and `fetch`. It can't see what our own code means by them, or inside a Postgres connection, so `src/trace.ts` adds these:

```text
tool.call                   app.tool, app.outcome, app.user_id
├─ db.transaction           app.write, app.queries
│  └─ db.connect            wide here: Neon was asleep
├─ queue.send               which queue, how many messages
└─ workflow.start           also approve, confirm, terminate, status

queue.message               app.outcome, app.attempts (one per message)
└─ db.transaction

workflow.step               app.step (one per try of a step)
└─ db.transaction
```

- **A trace stops at a queue and at a Workflow.** Cloudflare starts a new one for the consumer. `app.request_id` is on both sides, so search for that to get from one to the other.
- **`app.queries` that grows with the amount of data** is a query inside a loop.
- **A failed span** has `error.type`. The dashboard can't filter on a span's status, but it can filter on that.
- Workers only move their clock when they wait for something, so a `durationMs` of 0 means "no waiting", not "no work".

## What is never in them

Logs and traces are read by people outside the customer's company, so they hold **IDs, counts, names of tools and outcomes**, and nothing else: no tool input or result, no SQL, no email address or name, no token, no webhook address, and no database error's message, because Postgres quotes row values in it.

- `describeError` in `src/db.ts` and `traced` in `src/trace.ts` take the kind of an error and leave its text.
- Cloudflare's own line per request (`invocation_logs`) is off: it would hold the URL, the headers and the caller's address. Cloudflare's automatic spans still record each request's address path, as any web server does.
- A user ID is still personal data in many countries. It means nothing without the sign-in database, and it is gone from here after a week.
- `test/observability.test.ts` calls tools with known values and fails if one of them turns up in a line or a span. It checks our spans, not Cloudflare's.

## Not set up

- **Alerts.** Nobody is told when `failed` lines appear; someone has to look. For a paying client, alert on `outcome = failed`, `audit_failed` and the two dead-letter queues.
- **Longer history.** After 7 days only the audit log is left. Cloudflare can export logs and traces to another service.
