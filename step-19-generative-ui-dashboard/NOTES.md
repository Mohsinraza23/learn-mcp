https://learn-mcp-step-19.mohsinrazaai90.workers.dev/mcp

# Step 19 notes: generative UI dashboard

## Environments

| | dev | production |
|---|---|---|
| Where | my computer only (`npm run dev`, `npm test`) | `learn-mcp-step-19`, second Cloudflare account |
| Neon | first project, branch `step-08-dev` | **shared with step 18:** project learn-mcp-2, branch `step-18-production` |
| Hyperdrive | none (local connection) | **shared with step 18:** `learn-mcp-step-18-db` and `learn-mcp-step-18-enterprise-db` |
| D1 | local copy | `learn-mcp-step-19-auth` (`3ade4362-93ae-4445-9f0d-f899aa8478b7`, APAC) |
| KV | local copy | `learn-mcp-step-19-settings` (`d01e20774b2445afa31f17773d893ba6`) |
| Queues | local copies | `learn-mcp-step-19-order-imports`, `-order-imports-dlq`, `-sales-events`, `-sales-events-dlq` |
| Workflow | local copy | `learn-mcp-step-19-sales-report`, created by the first deploy |

`npm run deploy` deploys production: there is no other deployed environment.

## The dashboard: which request opens which screen

| # | The user asks | Tool or skill | Screen |
|---|---|---|---|
| 1 | How did July go? | `get_sales_kpis` (new) | key figures (cards, new) |
| 2 | Show sales by month | `get_sales_summary`, month | sales chart |
| 3 | Who are our top customers? | `get_sales_summary`, customer | sales chart |
| 4 | Show me Aisha's orders | `list_orders` | orders table |
| 5 | What are our best categories? | `answer_business_question` | sales answer (chart, new) |
| 6 | What are our biggest orders? | `answer_business_question`, `largest_orders` | sales answer (table, new) |
| 7 | I need to enter an order | `open_order_form`, then `create_order` | order form |
| 8 | Do my July review | `monthly-sales-review` skill | key figures, product chart, largest orders |
| 9 | Build our 2026 sales report | `start_sales_report`, then `get_report_status` | report status |
| 10 | Can I give 12% off? | `search_sales_policy` | none, on purpose: a sentence and its source answer it better |

- **Widget library:** `widgets/library/` has `KpiCard`, `DataTable`, `BarChart`, `Form` and `Report`. All five take the same `title`, `caption`, `busy`, `error` and `data`, and all six screens are built from them. Colours follow the app's light or dark theme through `widgets/shared/styles.css`.
- **Comparison period:** `get_sales_kpis` compares whole calendar months with the same number of months before, and anything else with the same number of days before. The monthly target appears only for exactly one month, and is today's target even for a past month.
- **Evals:** [evals/dashboard.json](evals/dashboard.json) has 20 prompts with the expected tool and screen, and [evals/DASHBOARD.md](evals/DASHBOARD.md) is the checklist to fill in. 2 of the 20 were run in claude.ai: D4 passed and D1 failed. The other 18 are **not run: time**, and so is ChatGPT (all 20).

## Setup log

- 2026-12-19: step 18's tracked files copied, staging removed, and the D1 database, KV namespace and four queues above created.
- 2026-12-19: both D1 migrations applied. Full test run before the first deploy: 766 Worker tests and 40 widget tests passed (the Worker tests took 56 minutes against Neon).
- 2026-12-19, 15:05 UTC: first deploy with `npm run secrets:production`, version `33d87a37-fc82-4151-8540-89537aafcfb3`, still step 18's features. Both secrets are listed, all four queues have this Worker as consumer, and `npm run smoke:production` passed.
- 2026-12-19, about 18:20 UTC: dashboard deployed, version `72a984c1-543f-44d2-8e57-e500639f5038`. Size 1,552 KiB compressed (the free limit is 3 MB). No new tables or secrets. `npm run smoke:production` passed. It checks sign-in only, not the screens.
- 2026-12-19: Harbor demo data copied into my company with `npm run db:seed:production -- --org <ID>`: 9 orders, 13 lines.
- 2026-12-19: Harbor sample policies loaded with `npm run embed:production -- --org <ID> --from harbor`: 3 documents, 16 passages, 4 product descriptions. No monthly target is set.

## Seen in Claude and ChatGPT

- **Claude (claude.ai, 2026-12-19):** [claude.png](claude.png) shows "How did July go?" opening the key-figures cards, with the start of the product chart Claude added below them. [claude-2.png](claude-2.png) shows "Show me this year's sales month by month" opening the sales chart.
- **ChatGPT:** not run: time. There is no `chatgpt.png`.

## Tests for the dashboard

- **Run:** the typecheck, the architecture check, both eval checks, 64 widget tests, and the affected Worker tests with all of `test/tenancy` (18 files, 289 tests).
- **The result took three runs.** In the first, 16 files passed and 2 failed (`skills.test.ts` and `tenancy/lifecycle.test.ts`) while my computer was asleep. A rerun failed with connection errors to Neon. The third passed all 31 tests in those two files, with no code change in between.
- **The full suite was skipped on purpose to save time** (it takes about an hour). Its last full pass was before the dashboard was built: 766 Worker tests. Not rerun since: 33 files, including auth, imports, reports, events and drafts, whose code did not change.

## Known limits

- **Step 19 shares step 18 production's Neon branch and both Hyperdrive configs,** as steps 11 to 13 shared step 10's. The free plan allows 10 Hyperdrive configs per account and 8 are used. Step 19's companies come from its own D1, so their `org_id`s are new, and forced row-level security keeps their rows apart from step 18's.
- **Migrations may only add tables.** Even then, step 18's migration commands would stop on that branch, because its folder wouldn't have the new file (its live Worker would keep working). Step 19 has none of its own so far.
- **Never reset `stockroom_app`'s password on step-18-production for step 19:** it would cut off step 18 too. The script that does it works on dev only here.
- **No staging and no CI workflow.** The typecheck, tests and architecture check run by hand before each deploy, and `npm run smoke:production` after it.
- **No hourly cron.** The free plan allows 5 triggers per account and my step 18 notes count 4, so the last is kept for step 20. If an event's queue message is lost, the event waits until that company's next event.
- **"How did July go?" opens three screens, not one.** The audit log shows Claude ran `get_sales_kpis` and then the rest of the `monthly-sales-review` skill's tools, although the skill's description says the key figures alone answer that question. Not fixed yet.

## Retrospective: generative UI or a fixed UI?

In this step the model picks the screen and the server owns the screens: six approved widgets, filled only by its own tools. These are my conclusions from two prompts run in Claude and from building the widgets, not from a full evaluation.

**Where generative UI helped**

- **Questions nobody planned a page for.** "How did July go?" and "show me this year's sales month by month" opened different screens, with no menu to learn and no dates to pick. Claude worked out the dates itself.
- **The answer comes with words.** Under the month chart, Claude pointed out that there were no sales after July. A fixed chart would have shown seven bars and left the reader to notice.
- **One answer can need several screens.** The monthly review is a skill that names three tools in order, so a new kind of review is a page of instructions, not a new front end.
- **Choosing no screen is also a choice.** A discount question is designed to get a sentence and its source.

**Where a fixed UI is better**

- **When it must be the same every time.** "How did July go?" opened three screens where the design says one. For a report people compare every Monday, or an approval, that isn't good enough.
- **Entering and confirming data.** The order form is a fixed form on purpose. The model decides when to open it, never which fields it has, and the server asks before it saves.
- **Daily monitoring.** Someone who checks the same four numbers each morning shouldn't have to ask for them and wait for a model each time.
- **Dense work.** Sorting, filtering and comparing hundreds of rows is faster in a full page than in a small frame in a chat.

**What I would tell Stockroom:** use generative UI for questions and reviews, and a fixed screen for entry, approval and anything watched all day. Let the model choose between approved widgets and never draw its own: the numbers stay the server's, and each widget can be tested.

## Reflection

1. **What I learned:** a library of approved, well-described widgets lets the model pick the right screen for each question.
2. **What was hard:** long test runs and Neon connection drops; I reran only the affected files.
3. **What I will learn next:** billing and listing the server (step 20).
