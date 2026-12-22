# Verification: Stockroom Inventory (step 21), 2026-12-22, commit `1512505`

**Draft.** Levels 1 and 2 passed in CI on `1512505`, the commit now on staging and production. Level 3 has manual screenshots only; the agent-driven browser run on staging is still to do. Level 4 has the client's five acceptance tests (3 passed, 2 failed), with the exact figures still to check. If `step-21-done` goes on a later commit, update the commit and the CI run here.

The four levels follow [docs/agentic-app-verification.md](../docs/agentic-app-verification.md).

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck` (server, tests, widgets), `bash scripts/check-architecture.sh` (5 rules); my own review of the diff is **not done yet** | pass: 0 type errors, 5 rules, 0 broken | [CI run #1](https://github.com/Mohsinraza23/learn-mcp/actions/runs/51061991323), job `checks` |
| 2. Automated tests | Worker suite in the Workers runtime: inventory, approval Workflow, cross-tenant, injection, scopes, auth, security, limits, company tools, db, migrator; widget tests | pass in CI; locally 110 of 110 Worker tests before injection (4 of 4) was added, widget tests 12 of 12 | [CI run #1](https://github.com/Mohsinraza23/learn-mcp/actions/runs/51061991323), jobs `checks` and `staging-tenancy` |
| 2. Eval set | `evals/prompts.md`, 25 prompts with the expected tool and screen | 3 of 25 run per client, 3 of 3 as expected; 22 not run (time) | NOTES.md section 14 |
| 3. Browser | so far: manual screenshots in claude.ai (company A) and ChatGPT (company B) on production. To do: agent-driven run on staging | 6 screens shown as expected; ChatGPT showed only company B's data | `claude.png`, `claude-2.png`, `claude-3.png`, `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png` |
| 4. Domain | the client's 5 acceptance tests, in ChatGPT on production as company B | **3 of 5 pass, 2 fail**; exact figures not checked yet | `verification/oracle.md`, CLIENT.md |

## The release: CI run #1

[Run #1](https://github.com/Mohsinraza23/learn-mcp/actions/runs/51061991323), commit `1512505` on `main`, 2026-12-22, 17 min 17 s, screenshot `ci.png`. Every job passed:

| Job | What it did | Result |
| --- | --- | --- |
| `checks` | architecture, typecheck, widget tests, all Worker tests on a throwaway Postgres | pass |
| `build` | staging and production from one commit, same code bundle | pass |
| `deploy-staging` | deployed the staging build | pass |
| `smoke-staging` | `/mcp` refuses unsigned calls; metadata names staging | pass |
| `staging-tenancy` | cross-tenant and injection suites on the `step-21-staging` Neon branch | pass |
| `deploy-production` | after my approval: deployed the production build, smoke-tested it | pass |

## Level 1: source code

- **Typecheck:** `cf workers types && tsc` for the server, `tsc -p test`, `tsc -p widgets`, all in strict mode.
- **Architecture** (`ARCHITECTURE.md`, checked by `scripts/check-architecture.sh`, which CI runs first):
  1. only `src/db.ts` opens a transaction or sets the tenant;
  2. only `src/db.ts` uses the Postgres driver;
  3. Durable Object names come only from `tenantObjectName`;
  4. no tool input takes an organization or user ID;
  5. only `src/env.ts` reads secrets.
- **Review: not done yet.** I haven't reviewed the diff myself. To read first: the data model (`db/migrations/0003_inventory.sql`), the tools' role checks (`src/inventory/tools.ts`) and the Workflow's authority re-check (`src/inventory/approval.ts`).

## Level 2: automated tests

| Suite | What it proves | Result |
| --- | --- | --- |
| `test/inventory.test.ts` | stock and paging, never below zero, retries recorded once, counts, key figures, staff vs manager, the draft, the reorder form, strict inputs | 13 of 13 |
| `test/approval.test.ts` | the Workflow end to end, reminders, reject, cancel, an approver demoted before sending, a starter removed, late deliveries | 7 of 7 |
| `test/cross-tenant.test.ts` | company B can't read, change or detect company A's data through any tool; in Postgres, as `stockroom_app`, row-level security is forced everywhere and nothing can be deleted | 9 of 9 |
| `test/injection.test.ts` | supplier names and order notes that give the AI orders are shown as data and cause no write; confirmations are bound to what was asked | 4 of 4 |
| the kept suites (auth, CIMD, security, scopes, limits, company tools, db, migrator) | sign-in, tokens, scopes, rate limits, migrations | pass (in the 110) |
| `widgets/test/inventory-widgets.test.tsx` | what each screen says, its buttons, hostile names stay text | 12 of 12 |

CI (`.github/workflows/step-21-ci.yml`) runs all of these on every push against a throwaway Postgres, and the cross-tenant and injection suites again on the `step-21-staging` Neon branch after each staging deploy.

## Level 3: the running app in a browser

**Tool:** *to fill: Claude in Chrome / the Claude app's browser / Chrome DevTools for agents / Playwright, and why.*

**Rules:** the browser signs in only as my test users in my test companies, on **staging**. I sign in myself; the agent never types a password. It records what it saw (figures, console errors, a screenshot), not a judgement.

**Test users:** *to fill: a manager and a staff member in staging company A, a manager in staging company B (seeded with `npm run db:seed:staging`).*

| # | As | Prompt | Expected on screen | Seen | Console errors | Screenshot |
| --- | --- | --- | --- | --- | --- | --- |
| B1 | A, staff | What's running low? | stock table, low items first, words not only colours | | | |
| B2 | A, staff | Help me reorder what's low. Add, submit | reorder form, then the PO card with status submitted | | | |
| B3 | A, manager | Approve the new order | confirmation with the PO number and total, then the PO card showing sent | | | |
| B4 | A, manager | How is the stockroom doing? | KPI dashboard with figures matching the oracle | | | |
| B5 | B, manager | What's running low? | only company B's items, in its own currency | | | |

**Manual screenshots so far** (production, 2026-12-22, as each company's owner): stock table, KPI dashboard and reorder form in claude.ai for company A (`claude.png`, `claude-2.png`, `claude-3.png`) and in ChatGPT for company B (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`). ChatGPT showed only company B's data.

## Level 4: domain verification (the business oracle)

The five cases are the client's acceptance tests, run in ChatGPT on production as company B (Cedar). Details are in [`verification/oracle.md`](verification/oracle.md).

| Case | Result |
| --- | --- |
| O1. What is about to run out? | pass |
| O2. How much sugar is left? | pass |
| O3. Make an order list for the supplier | pass |
| O4. Add 2 cartons of Coca-Cola | **fail**: ChatGPT did not reach the tool, and the product isn't in the sample catalog |
| O5. How much oil and ghee sold last week? | **fail**: no sales report |

A pass means the client got the right kind of answer. The figures weren't written down, so comparing them with answers I work out myself, under a match rule set beforehand, is still to do.

## What failed and what I changed

Found while building, before this verification:
- A product from a different supplier was quietly added to a draft for Paper Co. Fixed: without a named supplier, a product only joins a draft for its preferred supplier (`test/inventory.test.ts`).
- The audit-log isolation test read the log before the background write landed. Fixed in the test by waiting for the row; the server was right.
- The smoke script still checked step 20's billing pages. Fixed.
- The first run of the seed script reached the wrong database (`neondb`) and failed inside its transaction, changing nothing. Fixed to use each environment's own database.

From level 4: O4 and O5 failed. **Nothing has been changed for them yet**; both are known limits in NOTES.md section 9.

## What this does not prove

- **No human review of the code yet:** level 1 rests on the typecheck and the architecture check only.
- **22 of 25 eval prompts haven't been run** in any client, including every write with its confirmation, the staff refusals as a real staff member, and the cross-company prompt.
- **Claude Desktop** hasn't been tried; neither has ChatGPT at level 3 by an agent.
- **Real volumes:** tested with 10 products per company, not thousands of products or years of movements.
- **Time:** the Workflow's reminders and late deliveries are tested with forced timeouts and a moved date, not by waiting real days on staging.
- **A real client:** the tests were run with a family member playing a store owner, on sample data, not a real shop on its own stock.
- **Exact figures:** O1 to O3 passed on the kind of answer; the numbers haven't been compared with an independent answer. No money total, ranking, empty result or cross-tenant request is among the oracle cases.
- **Why ChatGPT didn't reach the tool in O4** is not known.
- **One timing-dependent flake** was seen once in the approval tests' setup and not since; its cause is unknown.
