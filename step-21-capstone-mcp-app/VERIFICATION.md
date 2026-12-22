# Verification: Stockroom Inventory (step 21), 2026-12-22, commit *to fill: the commit you tag `step-21-done`*

**Draft.** Levels 1 and 2 are filled in from runs on 2026-12-21 and 2026-12-22, before step 21 was committed, so the commit and the CI run links are still to fill. Level 3 has the first manual screenshots; the agent-driven browser run on staging is still to do. Level 4's oracle cases are left blank for me to choose from the client's acceptance tests (CLIENT.md) and work out myself, without the server's code.

The four levels follow [docs/agentic-app-verification.md](../docs/agentic-app-verification.md).

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck` (server, tests, widgets), `bash scripts/check-architecture.sh` (5 rules), my review of the diff | pass: 0 type errors, 5 rules, 0 broken | local runs 2026-12-21; CI run *to link* |
| 2. Automated tests | Worker suite in the Workers runtime: inventory, approval Workflow, cross-tenant, injection, scopes, auth, security, limits, company tools, db, migrator; widget tests | 110 of 110 Worker tests, then injection 4 of 4 added; widget tests 12 of 12 | local runs 2026-12-21; CI run *to link*; the staging tenancy job *to link* |
| 2. Eval set | `evals/prompts.md`, 25 prompts with the expected tool and screen | 3 of 25 run per client, 3 of 3 as expected; 22 not run (time) | NOTES.md section 14 |
| 3. Browser | so far: manual screenshots in claude.ai (company A) and ChatGPT (company B) on production. To do: agent-driven run on staging | 6 screens shown as expected; ChatGPT showed only company B's data | `claude.png`, `claude-2.png`, `claude-3.png`, `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png` |
| 4. Domain | *to fill: number of oracle cases* oracle cases from the client's acceptance tests, match rule decided before running | *to fill* | `verification/oracle.md` |

## Level 1: source code

- **Typecheck:** `cf workers types && tsc` for the server, `tsc -p test`, `tsc -p widgets`, all in strict mode.
- **Architecture** (`ARCHITECTURE.md`, checked by `scripts/check-architecture.sh`, which CI runs first):
  1. only `src/db.ts` opens a transaction or sets the tenant;
  2. only `src/db.ts` uses the Postgres driver;
  3. Durable Object names come only from `tenantObjectName`;
  4. no tool input takes an organization or user ID;
  5. only `src/env.ts` reads secrets.
- **Review:** I read the diff of the data model (`db/migrations/0003_inventory.sql`), the tools' role checks and the Workflow's authority re-check myself. *To fill: anything I changed after reading.*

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

The cases, the answers and the match rule are in [`verification/oracle.md`](verification/oracle.md), chosen and worked out by me from the client's acceptance tests, not from the server's code. Each case is compared twice: with the tool's structured result over MCP and with what the browser showed.

**Match rule** (decided before running): *to fill, for example: quantities exact; money exact to the cent in the company's currency; lists in the same order.*

| Result | Count |
| --- | --- |
| Cases | *to fill* |
| Match (tool and screen) | *to fill* |
| Mismatch | *to fill* |

## What failed and what I changed

Found while building, before this verification:
- A product from a different supplier was quietly added to a draft for Paper Co. Fixed: without a named supplier, a product only joins a draft for its preferred supplier (`test/inventory.test.ts`).
- The audit-log isolation test read the log before the background write landed. Fixed in the test by waiting for the row; the server was right.
- The smoke script still checked step 20's billing pages. Fixed.
- The first run of the seed script reached the wrong database (`neondb`) and failed inside its transaction, changing nothing. Fixed to use each environment's own database.

From levels 3 and 4: *to fill after the runs. No code is changed until I have read the mismatches.*

## What this does not prove

- **22 of 25 eval prompts haven't been run** in any client, including every write with its confirmation, the staff refusals as a real staff member, and the cross-company prompt.
- **Claude Desktop** hasn't been tried; neither has ChatGPT at level 3 by an agent.
- **Real volumes:** tested with 10 products per company, not thousands of products or years of movements.
- **Time:** the Workflow's reminders and late deliveries are tested with forced timeouts and a moved date, not by waiting real days on staging.
- **Real clients:** the acceptance tests haven't been run with the client yet (CLIENT.md).
- **One timing-dependent flake** was seen once in the approval tests' setup and not since; its cause is unknown.
