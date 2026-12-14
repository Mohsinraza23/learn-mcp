Live `/mcp` URL: https://learn-mcp-step-17.mohsinrazaai90.workers.dev/mcp

# Step 17 notes: Testing, evals and observability

How to find out what broke: [OBSERVABILITY.md](OBSERVABILITY.md). The prompts to try by hand, 10 of the 30: [evals/MANUAL.md](evals/MANUAL.md). Tools that overlap, with a proposed fix for each: [evals/TOOL-REVIEW.md](evals/TOOL-REVIEW.md).

## Resources

| Resource | Name |
| --- | --- |
| Cloudflare account | The second free account, shared with steps 14 to 16 |
| Worker | `learn-mcp-step-17` |
| Rate limiters | `MCP_LIMITER` (namespace 1701) and `SEARCH_LIMITER` (1702) |
| Worker secrets | `CONFIRMATION_KEY` (generated and never shown) and `BETTER_AUTH_SECRET` (I set it after the deploy) |
| D1 (sign-in) | `learn-mcp-step-17-auth`, both auth migrations applied |
| KV | `learn-mcp-step-17-settings` |
| Queues | `learn-mcp-step-17-order-imports`, `learn-mcp-step-17-sales-events`, and a `-dlq` for each |
| Workflow | `learn-mcp-step-17-sales-report` |
| Hyperdrive | **Shared with steps 15 and 16:** `learn-mcp-step-15-db` and `learn-mcp-step-15-enterprise-db` |
| Neon, development and tests | branch `step-08-dev` (tests make their own throwaway databases) |
| Neon, production | **Shared with steps 15 and 16:** branch `step-15`, because the project is at its branch limit |
| Neon migration | None in this step |

This step still uses `wrangler.jsonc` and `npx wrangler`, like my earlier steps. `compatibility_date` is the latest the installed runtime accepts.

## What each kind of check catches

| Check | Command | Catches what the others can't |
| --- | --- | --- |
| Unit tests | `npm test` | A wrong rule in one function, such as a CSV row or a cursor, with the exact input that breaks it |
| Integration tests over MCP | `npm test` | Pieces that work alone and fail together: token, role, row-level security, queue, Workflow. One company seeing another's data |
| Widget tests | `npm run test:widgets` | A button that sends the wrong arguments, or a screen that breaks on a bad answer |
| Architecture check | `bash scripts/check-architecture.sh` | A change that works and passes every test, but goes round a boundary |
| Eval check | `npm run evals -- --check` | A renamed tool or changed schema that the 30 prompts no longer fit. Free |
| Evals | `npm run evals` | Claude choosing the wrong tool, though every tool works |
| Manual pass | `evals/MANUAL.md` | What only a person can judge: the screen, the confirmation, whether the answer helps |

## New tests in this step

- `entry-points`: each queue name in `wrangler.jsonc` reaches its own consumer, an unknown queue is retried and not swallowed, the hourly sweep, and odd requests to `/mcp`.
- `failed-starts`: the queue or the Workflow engine refuses to start the work. The person is told, and the record says failed.
- `two-users`: two people sign in and work side by side over MCP, in two companies and then in one.
- `observability`: one log line for every tool call, the spans, and nothing private in either.
- `evals`: the 30 prompts still fit the real tools, and the scoring is right.
- `widget-host` (widgets): the buttons, errors and polling of all four screens, against a stand-in for the chat app.

**Result on 2026-12-14:** the CI steps ran in a clean copy with no `.env` or `.dev.vars`, but against throwaway databases on Neon, because this computer has no local Postgres. The architecture check, the typecheck, the eval check, 40 widget tests and all 50 Worker test files pass. `two-users` first failed three tests when the connection to Neon dropped. None of the three was an isolation check, and the file then passed three times in a row. The first run on GitHub then failed: see "The first CI run" below.

## The first CI run

The first push, on 2026-12-14, failed four tests that pass on Neon. Three failed because the CI database was set up differently. The fourth was a real bug.

| Test | Cause | Fix |
| --- | --- | --- |
| `sales` (customer details) and `flat-sales` (two emails) | **Sorting.** Neon sorts text with `C.UTF-8`, where a dot comes before any letter, so `a.khan` is before `aisha.khan`. The CI image uses `en_US.utf8`, which skips the dot. | `POSTGRES_INITDB_ARGS: "--locale-provider=builtin --locale=C.UTF-8"` in the workflow |
| `isolation-gaps` (TRUNCATE) | **Role.** CI ran the migrations as `postgres`, a superuser. Postgres says a superuser holds every privilege, so a `REVOKE` can't be seen. Neon's owner is not a superuser. | The workflow makes `stockroom_owner`, with the limits that matter here, and runs the migrations as it. pgvector needs a superuser to install, so it goes into `template1` first. |
| `audit` (a page at a time) | **A bug in `src/audit.ts`, from step 16.** `ORDER BY at` meant the text column named `at`, cut to whole seconds, not the real time. Entries from the same second came back in random order, and the next page could skip or repeat some. Neon is slow enough that the test's entries fell in different seconds, which hid it. | `ORDER BY audit_log.at DESC, audit_log.entry_id DESC`, and a test with three entries in one second |

I didn't change the sales query: its order is defined, and it is right on the database it runs on.

**How I know:** on throwaway databases on `step-08-dev`, English-style sorting made exactly the two sorting tests fail, with the same values as in CI. That used ICU, because Neon has no `en_US.utf8`. The old audit line failed the new test. With the fixes and Neon's own sorting, the five affected test files pass (68 tests).

**Still open:**

- CI runs Postgres 17 and Neon runs 18. That caused none of these failures.
- Step 17 was deployed again on 2026-12-14 with the audit fix. Step 16 still has the old line.

## A flaky test in CI

With the new settings, run #4 failed one test and run #5 passed, though only bootcamp documents had changed between them.

- **Test:** `audit`, "calls that never reached their tool". The `missing_scope` row was not there yet when the test stopped looking.
- **Cause:** before it writes a "rejected" row, the server waits for the client to finish reading the answer, for 10 seconds at most. The test never read the answer, so the row always took 10 seconds, and the test also stopped looking after about 10. Neon is slow enough to hide this, because each look takes over a second. The database in CI is fast, so it was a race.
- **Fix, in the test only:** the `missing_scope` check now reads the answer, as a real client does, and its row comes in about a second. The unknown-tool check still doesn't read it, on purpose: it is the only test of a client that hangs up. Instead the test now looks for at least 20 seconds (`i < 80`). The server's 10-second wait is unchanged.
- **Checked:** `audit.test.ts` passed every time in four runs on `step-08-dev`. CI has not run the fix yet.

## The architecture check

The five rules are in [ARCHITECTURE.md](ARCHITECTURE.md), and `scripts/check-architecture.sh` checks them. Two of the rules I first wrote didn't match the code:

- **Transactions and `set_config`:** I changed the rule. It named the tenant module, but `src/db.ts` already did this work alone.
- **Secrets:** I changed the code. `src/index.ts` read both secrets itself, so `src/env.ts` now does.

To prove that the check blocks something, `import { Client } from "pg";` was added to the top of `src/sales/tools.ts`, without committing it. The check printed this and ended with exit code 1:

```text
BROKEN rule 2 (only src/db.ts uses the database driver)
  src/sales/tools.ts:1:import { Client } from "pg";

Architecture check FAILED: 1 line(s) break a rule in ARCHITECTURE.md.
Change the code. If the rule is wrong, change the rule first, in a commit of its own.
```

The edit was undone, and the check passes again: `Architecture check passed: 5 rules, 0 broken.`

## Evals: why a short manual pass

`npm run evals` is written, in two parts: which tool Claude chooses, and a read-only run through the MCP connector. **It has never been run against the Claude API**, because I have no Anthropic API credits. Without a key it stops before sending anything.

I only had time for a manual pass of 10 prompts in claude.ai, not all 30. They are under "Short manual pass" in [evals/MANUAL.md](evals/MANUAL.md), with their first-pass and final results. They cover every group of prompts, the overlapping sales and report tools, a write that needs confirmation, another company's data and an off-topic request. The other 20 are marked "not run: time".

**This is less than the step asks for.** Without API credits, its checklist wants all 30 prompts by hand, in claude.ai and in ChatGPT. The 20 I didn't run say nothing about whether Claude picks the right tool: drafts, imports, the order form, the audit log and the sales target have no eval result.

**Result on 2026-12-14, claude.ai default model:** 5 Pass, 2 OK, 3 Fail, 20 not run. I changed no tools or descriptions, so the final result repeats the first pass without a second run.

- **The 3 Fails (O2, R1, C1):** Claude called `list_my_companies` before the expected tool, then chose the right one. The fix I propose for later is row 10 of [evals/TOOL-REVIEW.md](evals/TOOL-REVIEW.md).
- **The 2 OKs:** S4 used `get_sales_summary` where I expected `answer_business_question`. N1 called `list_my_companies` and `list_orders`, but showed nothing of Cedar's and said so.
- **Confirmations:** O2 and C1 both asked first. I declined C1 on purpose and O2 by mistake, so order HS-9001 was never created. Declining stopped both. Confirming an order in the chat is not tested here, and E1 had no events to show.
- **How I know:** I compared the tools and their order with the audit log. An earlier try that day is not counted, because the log showed that most of its calls never reached step 17. I ran all 10 again with only the step 17 connector on.

The short pass covers one client, and one try per prompt. A model doesn't always choose the same tool, so a pass means "it worked once", not "it always works".

## Setting up the company for the manual pass

This step has its own sign-in database, so my new company starts empty. After connecting in claude.ai and creating the company, I find its ID and copy the demo data into it:

```powershell
npx wrangler d1 execute AUTH_DB --remote --command "SELECT id, name FROM organization"
npm run db:seed:step17 -- --org <ID>
```

The copy includes the currency, fiscal year and sales threshold. It has no monthly sales target, which only prompt E2 needs, and E2 is not in the short pass.

## Known limits

- **ChatGPT was skipped.** My plan does not allow custom MCP servers, so there is no `chatgpt.png`.
- **Steps 15, 16 and 17 share one database.** This step changes no table, so the earlier ones keep working.
- **The tests can't prove Cloudflare's side:** that logs and spans arrive in the dashboard has to be seen after the deploy.

## Reflection

Put this in the Reflection section of NOTES.md exactly as written, with no other changes:
1. What I learned: tests catch broken code, evals catch the model choosing the wrong tool, and an architecture check in CI stops a change that crosses a boundary even when every test passes.
2. What was hard: no API credits and little time. I got past it with a written eval script and a short manual pass in claude.ai, recorded honestly in NOTES.md.
3. What I will learn next: deploying and testing across claude.ai, Claude Desktop and ChatGPT (step 18).
Don't commit or push.