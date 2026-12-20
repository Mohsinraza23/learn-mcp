https://learn-mcp-step-20.mohsinrazaai90.workers.dev/mcp

# Step 20 notes: billing and distribution

## Environments

| | dev | production |
|---|---|---|
| Where | my computer only (`npm run dev`, `npm test`) | `learn-mcp-step-20`, second Cloudflare account |
| Neon | first project, branch `step-08-dev` | **shared with steps 18 and 19:** project learn-mcp-2, branch `step-18-production` |
| Hyperdrive | none (local connection) | **shared with steps 18 and 19:** `learn-mcp-step-18-db` and `learn-mcp-step-18-enterprise-db` |
| D1 | local copy | `learn-mcp-step-20-auth` (`ec11e191-6747-41ff-bc9e-308e6a8bd357`) |
| KV | local copy | `learn-mcp-step-20-settings` (`92e225ae5a774893af85a7244e69fe97`) |
| Queues | local copies | `learn-mcp-step-20-order-imports`, `-order-imports-dlq`, `-sales-events`, `-sales-events-dlq` |
| Workflow | local copy | `learn-mcp-step-20-sales-report`, created by the first deploy |
| Stripe | none (tests play Stripe) | test mode only |

`npm run deploy` deploys production: there is no other deployed environment, no staging and no CI workflow.

## The plans

Per company and calendar month (UTC), in [src/billing/plans.ts](src/billing/plans.ts):

| | Free | Pro | Team |
|---|---|---|---|
| Price a month | $0 | $19 | $49 |
| Tool calls | 300 | 3,000 | 15,000 |
| Report months (a year is 12) | 24 | 240 | 1,200 |
| Imported rows | 200 | 5,000 | 50,000 |

**Do they cover the costs?** All companies share one Worker and one Neon compute, so the bill has a ceiling, not a price per call:

- Neon Launch is $0.106 per compute hour. At 0.25 of a compute awake all month that is about 182 hours, or $19.
- Workers Paid is $5. Together about **$25 a month** before storage, however the calls are spread.
- One Team customer, or two Pro, pays for that. The limits are there so one company can't use up what the others share.
- Today everything runs on free plans and costs $0.

**How it works**

- **Every tool call** is counted before the tool's own code runs. `get_my_plan`, `upgrade_plan` and `remove_member` are never counted, so a company at its limit can still look, upgrade and take access away. The second call of a confirmation counts too. `tasks/*`, `events/*` and `skills/*` requests don't.
- **Asking first:** an action that takes 25% or more of a monthly limit says so and waits for a yes. A year's report is 50% of Free, 5% of Pro.
- **Given back** if the server is why it failed: a tool call that broke, a report or import that couldn't start, a report that was already open. Not given back: a report cancelled or refused later, or bad rows in a file.
- **Paying:** `upgrade_plan` makes a Stripe page and opens it through the app (URL mode), or gives the link. The plan changes only when Stripe's signed event arrives. Changing or cancelling is done from the `/plans` page, in Stripe's portal.
- **Cancelling** keeps the plan until the end of the paid month. When it ends, queued imports and unfinished reports stop at their next check. A report that is already built can still be approved.

## Setup log

- 2026-12-20: step 19's files copied, and the D1 database, KV namespace and four queues above created. Step 18's live server and step 19 were not touched.
- 2026-12-20: both D1 migrations applied to `learn-mcp-step-20-auth`.
- 2026-12-20: migration 0017 applied to both databases on `step-18-production` (`npm run db:migrate:all:production`).
- 2026-12-20: first deploy with `npm run secrets:production`, version `e768394d-67f2-4385-ad24-6fd01be99827`. All four secrets are listed; the two Stripe ones hold a placeholder, so payments are off until I paste mine.
- 2026-12-20: for a few minutes the new address answered some requests with 404 and the smoke test failed twice. Then it passed, and 20 of 20 checks of the plans page and webhook answered as they should. Steps 18 and 19 still answer 401 without sign-in.

## Stripe setup (mine to do)

1. `npm run stripe:setup`, and paste the **test** secret key at its prompt. It makes the two products and prices, the portal's settings and the webhook. Running it twice is safe.
2. `npx cf workers secrets update STRIPE_SECRET_KEY --worker learn-mcp-step-20`, and paste the same key.
3. In the Stripe Dashboard, open the webhook for `https://learn-mcp-step-20.mohsinrazaai90.workers.dev/stripe/webhook` and reveal its signing secret. Then `npx cf workers secrets update STRIPE_WEBHOOK_SECRET --worker learn-mcp-step-20`, and paste it.
4. `npm run smoke:production` then says the webhook refuses unsigned events.

Demo data for my company: `npm run db:seed:production -- --org <ID>`, then `npm run embed:production -- --org <ID> --from harbor`.

## A bug found with real Stripe

- **What happened:** every checkout failed, in `upgrade_plan` and on `/plans`, with Stripe's 400 `invalid_request_error`.
- **Why:** the code sent `payment_method_types`, which Stripe [removed from Checkout Sessions](https://docs.stripe.com/changelog/endive/2026-09-30/remove-payment-method-types-checkout-sessions.md) in version 2026-09-30, and we name a later version. The keys and prices were right.
- **Why the tests missed it:** the fake Stripe accepted any field. It now refuses a field it doesn't know, as the real one does.
- **Fixed on 2026-12-21:** it sends `allowed_payment_method_types`, and the log now holds Stripe's type, code, field and message, without keys, IDs or emails. All 19 billing tests passed in one run. Deployed as version `b0492dd2-c30d-42b7-bcc4-0929e68aa3eb`, and Stripe then made a payment page for a live `upgrade_plan` call.

## Tests

- **Run:** the typecheck, the architecture check, 66 widget tests, and 24 Worker test files: `test/billing.test.ts` (18 tests then, 19 now), all of `test/tenancy`, and the files this step touches (tools, roles, scopes, data matrix, isolation gaps, router, evals, secrets, entry points, failed starts, imports, reports, report tasks, confirm, authority, audit).
- **Every test passed, but not all in one run.** The first run of the billing tests passed completely. In later runs 11 tests failed on slow or dropped connections to Neon (connection attempts given up after 10 seconds) and passed when rerun, with no code change in between.
- **One test was changed on purpose.** `isolation-gaps.test.ts` said the Worker may call no `SECURITY DEFINER` function. The webhook's lookup is one, so the test now allows exactly that function, with its exact shape.
- **The full suite: not run: time** (about an hour). The other 28 files, such as auth, drafts and the sales queries, were not run in this step. Their own code did not change, but every tool call now passes the plan check first, so run the full suite before relying on them.

## Results in the clients

| What | Result |
|---|---|
| Claude (claude.ai, 2026-12-20): a report over the monthly limit is refused, with the upgrade link | Done: [claude.png](claude.png). On Free, the 2024 to 2025 report used all 24 report months, then "Now build our 2023 sales report" was refused with nothing changed, and Claude gave the `/plans` link |
| Claude (2026-12-21): `get_my_plan` and its widget | Done: [claude-2.png](claude-2.png). Free plan: 15 of 300 tool calls, 24 of 24 report months ("Limit reached"), 0 of 200 imported rows, and the "See plans in browser" button |
| Stripe test-mode payment confirmed by the webhook | **Not confirmed: time.** After the checkout fix, `upgrade_plan` opened Stripe's page (2026-12-20, 19:37 UTC). No payment event reached `/stripe/webhook` in the minutes after, and the company stayed on Free. The likely cause is the webhook's signing secret (`STRIPE_WEBHOOK_SECRET`), with the endpoint's delivery list in Stripe still to check. To finish: pay on a new page, look at the endpoint's deliveries in Stripe, and if they fail, paste the signing secret again with `npx cf workers secrets update STRIPE_WEBHOOK_SECRET --worker learn-mcp-step-20` and resend the event |
| ChatGPT | **Not run: time.** There is no `chatgpt.png` |

## The six attack tests

| Attack | Result |
|---|---|
| A member upgrades the company, by tool and on the page | refused, and no payment page is made |
| A's payment with metadata naming B, in both directions and on both tiers | only A's plan changes |
| The same event six times, five at the same moment | one change, one audit row |
| Older events after newer ones, and in the same second as a cancellation | nothing is undone |
| Twenty calls at once with seven left | exactly seven work |
| The plan ends with an import and reports queued | the next batch or step stops, with the reason |

## Known limits

- **Step 20 shares step 18 production's Neon branch.** Migration 0017 adds three tables and one function and changes nothing that was there. **Step 18's and step 19's own migrate commands would now stop on that branch,** because their folders don't have 0017. Step 18's live server is not affected: it never runs migrations and never reads the new tables. The same goes for step 19's.
- **Never reset `stockroom_app`'s password on step-18-production for step 20:** it would cut off steps 18 and 19 too.
- **The hourly sweep uses the account's fifth and last free cron trigger.** Set `sweepCron` to `null` in [environments.ts](environments.ts) to free it.
- **Test mode only.** The code refuses a live Stripe key and ignores live events.
- **Not ready to list.** [DISTRIBUTION.md](DISTRIBUTION.md) says what is missing.
- **Removing a company's demo data leaves its plan and payment records,** on purpose.

## Reflection

1. **What I learned:** plans and limits are checked on the server on every call, and payment happens on Stripe's page outside the chat.
2. **What was hard:** a Stripe API change broke checkout; I found it from the logs and the changelog.
3. **What I will learn next:** building the capstone for a real client (step 21).
