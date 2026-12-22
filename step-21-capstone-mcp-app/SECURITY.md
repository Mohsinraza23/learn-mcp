# Security: Stockroom Inventory threat model

Step 21. Every risk below names the control that handles it and the test that proves the control works. If a control changes, its test must still pass; if a new risk is found, it gets a row and a test before it is called handled.

## What we protect

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's stock, products, suppliers, prices, purchase orders and notes | Neon, forced row-level security | Leaking one company's data to another ends the business |
| The right to spend money: approving, cancelling and writing off | Roles in D1 (owner and admin are managers, member is staff) | An approved order commits the company's money; a write-off can't be undone |
| Stock history | `stock_movements`, append-only | Stock on hand is computed from it; a lost or doubled movement makes every figure wrong |
| Sign-in data: users, sessions, OAuth clients, tokens, signing keys | D1 | Whoever holds these is the user |
| Secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, the connector role's password | Worker secrets, Hyperdrive configs, git-ignored files | They open everything above |
| Each person's draft order | Their own `UserState` Durable Object | Private to one person |

## Who might attack

| | Attacker | Has |
| --- | --- | --- |
| A | Anyone on the Internet | The public URL |
| B | A user of another company | A valid token, for their own company |
| C | Staff in the same company | A valid token and the staff role |
| D | A removed or demoted person | A token issued before the change, or an order or approval they started |
| E | Someone who types text another person's AI will read | A supplier name, a product name or an order note |
| F | A malicious or careless MCP client | The user's token and the AI's tool calls |

## Entry points

| Entry point | Who can reach it | What it can do |
| --- | --- | --- |
| `/mcp` tools | Anyone with a token for this server | Everything below, within company, role and scope |
| `/mcp` resources | The same | The four widget pages (they hold no data) |
| Widgets | The host's sandboxed iframe | Show our results; call our tools as the user, through the host |
| Elicitation answers and `requestState` | The client | Both are under the caller's control |
| `/api/auth/*`, sign-in pages, `/.well-known/*` | Everyone | Sign up, sign in, register an app, consent |
| The approval Workflow | Only our Worker | Sends orders and writes reminders days after the request |
| The `UserState` Durable Object | Only our Worker, by a name built from the verified token | Drafts, limits, used confirmations |

## The risks, ranked, and the test for each

Ranked by how bad it would be, times how easy it would be without the control.

| # | Risk | Attacker | Control | Test that proves it |
| --- | --- | --- | --- | --- |
| R1 | **One company reads or changes another's data**: by SKU, order number, supplier name, a guessed ID, or a draft | B | The company comes only from the token. Strict inputs (no tool takes an `org_id`). Forced row-level security per transaction. Foreign keys include `org_id`. The draft object is named from the token. | `test/cross-tenant.test.ts`, "through the tools, company B sees nothing of company A" (5 tests) |
| R2 | **The connector role is too strong**: it bypasses row-level security, deletes history, or reads through a view that runs as its owner | B, F | `stockroom_app` without BYPASSRLS. No DELETE or TRUNCATE on any table. UPDATE only on the columns tools change. `stock_levels` is `security_invoker`. | `test/cross-tenant.test.ts`, "in Postgres, as stockroom_app" (4 tests) |
| R3 | **Prompt injection turns a read into a write**: a supplier name or order note tells the AI to approve or cancel orders | E | Untrusted text is quoted and put on one line, with a note beside it. The role is checked, and the person confirms every destructive call on the server. | `test/injection.test.ts`, "a supplier name and an order note that are orders to the AI" |
| R4 | **A destructive call runs without the person's approval**, or an approval is forged, changed, reused or spent on something else | C, F | Step 16 confirmations: an HMAC-sealed `requestState` or `confirmation_token`, bound to company, user, tool, arguments and summary, single-use through the Durable Object, and expiring. The summary quotes the names. | `test/injection.test.ts`, "a confirmation is bound to what it was asked for" and "a name that tries to rewrite the confirmation question" |
| R5 | **Staff do what only managers may**: approve, cancel, write off, edit the catalog or settings | C | The role is re-read from D1 on every request and checked inside each tool, not by hiding tools. | `test/inventory.test.ts`, "lets staff record sales and build orders, and refuses them manager actions" |
| R6 | **Stale authority**: a demoted approver's approval is still sent days later, or an order whose submitter has left is still processed | D | The Workflow re-reads the approver's role in D1 right before marking an order sent, and the submitter's membership when the run starts. | `test/approval.test.ts`, "authority is re-checked right before the consequential action" (2 tests) |
| R7 | **An over-powerful token**: a read-only connection approves orders | F | One OAuth scope per tool (`stockroom:read`, `:write`, `:admin`), checked by `requireScopes`, plus the role. | `test/scopes.test.ts` (every tool refused without its scope, a read-only token, admin scope without the admin role) |
| R8 | **A forged, foreign or replayed token** | A, F | Better Auth checks the signature, issuer, audience (this `/mcp`) and expiry. Refresh tokens rotate. The token never reaches a tool handler. | `test/auth.test.ts`, "the token check on /mcp"; `test/security.test.ts`, "access tokens" |
| R9 | **Wrong stock from races and retries**: two sales take the last item, a retried call records twice, a retried submit makes two orders | C, F | The product row is locked before stock is read. `request_ref` is unique per company. A submit uses the draft's ID and version as its reference. A delivery's movements are keyed by order and line. | `test/inventory.test.ts`, "never lets stock go below zero, and records a retried movement once"; `test/approval.test.ts`, "waits for a manager, is sent with the supplier's lead time, and closes on delivery" (a second delivery adds nothing) |
| R10 | **Abuse and runaway loops** make the server slow or costly | A, F | 120 requests a minute per user (rate-limit binding), 20 writes a minute per user (Durable Object), a request-size limit, and sign-in rate limits. | `test/limits.test.ts`; `test/security.test.ts`, "rate limits on sign-in" |
| R11 | **Cross-site and redirect attacks on sign-in**: a code sent to an unregistered redirect, consent posted from another site | A | Better Auth's redirect check, origin checks on cookie routes, and CORS that never exposes a session. | `test/security.test.ts`, "redirect URIs", "cross-site requests to the cookie-based routes", "CORS" |
| R12 | **Script in a name runs inside a widget** | E | React escapes all text. Widgets load nothing from the network (an empty CSP list) and run in the host's sandbox. | `widgets/test/inventory-widgets.test.tsx`, "a name of … stays text" |
| R13 | **A secret leaks**: into git, a log, or code that reads secrets anywhere | A | Secrets are read only in `src/env.ts` (architecture rule 5), set with `cf workers secrets update` by a person, kept in git-ignored files. Logs record error kinds, never messages or values. | `scripts/check-architecture.sh`, rule 5 (CI's first check); `test/security.test.ts`, "BETTER_AUTH_SECRET" |

## Secrets and how to rotate them

| Secret | Where | Rotate by | Effect |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret, per environment | `npm run secrets:<env>` with a new value, then deploy | Every session and token ends; users sign in again |
| `CONFIRMATION_KEY` | Worker secret, per environment | The same | Unanswered confirmations stop working; the person is asked again |
| `stockroom_app` password | Neon role, per branch; inside the Hyperdrive config | Reset it in the Neon console, then `npm run hyperdrive:create -- hyperdrive-<env>.json --edit <id>` | The config keeps its ID; the Worker isn't redeployed |
| Neon owner strings | Your git-ignored `.env`; staging's in GitHub secrets for CI | Reset the owner password in Neon and update both | Migrations and CI's staging tests need the new one |
| `STEP21_CLOUDFLARE_API_TOKEN` | GitHub secret | Make a new token in the dashboard (Workers deploy, second account only), replace it, delete the old one | CI deploys with the new one |

## What is still a risk

- **Self-approval.** A manager may approve an order they submitted. Fine for a one-manager shop; a larger customer will want separation of duties (NOTES.md, section 9).
- **Reminders are only shown in the app.** A manager who never opens it won't see them. Email needs a provider and its own threat review.
- **The dev branch's `stockroom_app` password was exposed** in a chat on 2026-12-21. It reaches only throwaway test data on `step-08-dev`, but it must be reset (NOTES.md log).
- **The AI can still be fooled into a read.** Injection can make it show this company's own data to its own user in a misleading way. It can't cross companies or write without the person, but it can mislead them.
