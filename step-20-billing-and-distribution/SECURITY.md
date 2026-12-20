# Security: threat model

Written 2026-12-13, before any hardening code, by reading the whole server as step 15 left it, the [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) and the [authorization security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations).

## What we protect (assets)

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's orders, customers, prices, policies, playbook, reports | Neon, forced row-level security | Leaking one company's data to another ends the business |
| The right to change that data | Roles in D1 (owner, admin, member) | An order, an import or a published report can't be taken back with any tool |
| Sign-in data: emails, password hashes, sessions, OAuth clients and tokens, token signing keys | D1 | Whoever holds these is the user |
| Secrets | Worker secrets, Hyperdrive, git-ignored files | They open everything above |
| Draft orders, webhook subscriptions and their signing secrets | Each user's `UserState` Durable Object | Private to one person |
| The service and its free allowances | Workers, Workers AI, Queues, Workflows, Neon | Abuse makes the server slow, unavailable or costly |

## Who might attack (attackers)

- **A. A stranger on the internet.** No account, or one they just made (sign-up is open).
- **B. A user of another company.** Valid token, real membership, but not here.
- **C. A member who wants more.** Valid token for this company, wants an admin's powers.
- **D. A person who just lost access.** Removed or demoted while a token, a job or a confirmation is still around.
- **E. An outsider who can write text.** A customer, or whoever made the CSV file. Never signs in: their names and notes reach the model through our results.
- **F. A malicious or compromised app.** A client that registers itself, or a stolen token.
- **G. The model itself, steered by E.** It holds the user's real token and may call any tool with it.

## How they get in (entry points)

| Entry point | Who can reach it | What it can do |
| --- | --- | --- |
| `/mcp` tools | Anyone with a token for this server | Everything below, within company and role |
| `/mcp` resources and skills | The same | Widgets (no data) and skill files; `company-playbook` holds company text |
| `/mcp` prompts | Nobody: the server has none since step 5 | Nothing |
| Widgets | The host's iframe | Show our results, call our tools as the user |
| Elicitation | The client, on our request | Sends back answers and `requestState`, both under the caller's control |
| `tasks/*` and `events/*` | Anyone with a token | Read and cancel reports, read events, register webhooks |
| `/api/auth/*`, the sign-in pages, `/.well-known/*` | Everyone | Sign up, sign in, register an app, consent |
| Durable Objects | Only our Worker, by name | Drafts, limits, subscriptions |
| Queues and dead-letter queues | Only our Worker | Write orders and send webhooks long after the request |
| Workflow | Our Worker, the dashboard, the CLI | Build and publish reports over days |
| Cron (off in step 19, `environments.ts`) | Cloudflare | Wakes the event publisher, with no person behind it |
| Outgoing webhooks | We call an address a client chose | Can be aimed at someone else's server |

## The top risks, ranked

Ranked by how bad it would be, times how easy it is today.

| # | Risk | Who | What we found before hardening |
| --- | --- | --- | --- |
| R1 | **Prompt injection turns a read into a write.** A customer or product name tells the model to remove a member, invite an outsider or place an order, and it does | E, G | Results say "data, not instructions" in some tools only. Nothing but the model stands between the text and a destructive call: the tools say "confirm with the user first", which is a request, not a control |
| R2 | **A destructive or irreversible call runs without the user's approval**, or an approval is forged, changed, reused or borrowed | C, D, F, G | No server-side confirmation, except one question inside a long report task |
| R3 | **One company reaches another's data**: guessed IDs, an injected company name, a shared cache, a confirmation from elsewhere | B | Strong already (token company, row-level security, strict inputs). Confirmations are a new way across, so they must carry the company |
| R4 | **Stale authority.** A removed or demoted user's queued import, report, webhook or old confirmation still acts | D | Import batches check the role before waiting for the lock, so the answer can be old when the write happens. Report steps "ask to confirm", "read month" and "save report" don't check at all |
| R5 | **A token is used where it shouldn't be**: for another server, from another issuer, expired, or passed on to another service | A, F | Issuer, audience and expiry are checked. But the raw token travels on into every tool handler, where one careless `fetch` could send it out |
| R6 | **Over-powerful tokens.** A token for reading reports can also remove members | F, G | No scopes per tool: every token can call everything its user's role allows |
| R7 | **Malicious or oversized input** gets past the schema | A, C, E | Mostly tight. Gaps: an order's `customer_email` isn't checked as an email, product names may hold line breaks and other control characters, a webhook URL has no length limit in its schema |
| R8 | **A secret leaks** through git, logs, errors or results, and nobody knows how to replace it | A | No leak found. No rotation guide either |
| R9 | **Abuse runs up cost or takes the server down** | A, F, G | Writes are limited to 20 a minute per user. Reads, `tasks/*`, `events/*` and the AI searches have no limit |
| R10 | **Nobody can tell who did what** | C, D | One log line per tool call, kept for a short time, readable only by the operator. No record the company can read |
| R11 | **Page code in a widget** runs in the chat | E | React escapes it, the widgets load nothing from outside, and tests cover it |
| R12 | **The server is used to attack others**: a webhook aimed at a private address (SSRF), or an app's metadata URL | F | Step 15 checks the address, proves the endpoint wants it, and follows no redirect. App metadata comes from two allowed hosts only |
| R13 | **Sign-in attacks**: password guessing, a look-alike app on the consent page, a changed redirect, a replayed refresh token | A, F | Limits on sign-in, exact redirect URIs, no framing, the consent page shows the app's real host, refresh tokens work once |

## What was fixed, and the test that proves it

Each fix is enforced by the server. A sentence asking the model to behave is never counted as a fix. Run one file with `npx vitest run test/<file>`.

| # | Fix | Proving test |
| --- | --- | --- |
| R1 | Results that carry other people's text get a note saying it is data, and a mark in `_meta` (`src/untrusted.ts`). Names in text and questions are put on one line, in quotes. Those two only help the model. The control is R2: whatever the model was talked into, a change that can't be undone waits for the person | `injection.test.ts`: the AI obeys a customer's name completely, makes up confirmations too, and not one row changes |
| R2 | Eleven tools ask first, in a form, or in two calls where there are no forms (`src/confirm.ts`, next section) | `confirm.test.ts`: state or token missing, changed, expired, used twice, made with another key, from another user, from another company, for other arguments, for another tool, wrong word, declined, closed, role lost in between |
| R3 | Nothing new was needed for reads: company from the token only, forced row-level security, company in every key. The confirmation is bound to the company, and the new audit table has the same policy | `tenancy/*.test.ts` in both directions (guessed IDs and cursors, injected company names, shared caches), `data-matrix.test.ts`, `isolation-gaps.test.ts`, and the cross-company replays in `confirm.test.ts` |
| R4 | The role is read again inside the transaction that makes the change, with the row locked and nothing left to wait for: every import batch, and every report step that reads, saves or publishes. Work with no person behind it runs as `service:event-sweep` (may only queue messages) or `service:import-dead-letters` (may only mark rows failed) | `authority.test.ts`: removal and demotion mid-import and mid-report, and a removal while the batch waits. `imports.test.ts`, `reports.test.ts`, `report-tasks.test.ts`, `events.test.ts` |
| R5 | Signature, issuer, audience (this `/mcp` only) and expiry are checked on every request. The raw token now stops at that check: handlers get the claims, never the token, so no code can pass it on | `scopes.test.ts` (wrong issuer, audience and expiry, each signed with the real key), `security.test.ts` (changed, unsigned, other key), `secrets.test.ts` (no code reads the header) |
| R6 | Three scopes: `stockroom:read`, `stockroom:write`, `stockroom:admin`. Each tool needs exactly one (`src/scopes.ts`), and the user can untick any on the consent page. The role is still checked as well | `scopes.test.ts`: every tool and every Tasks, Events and Skills method refused without its scope, and an admin scope without the role |
| R7 | Emails must look like one, names must be one line without control characters, long text allows only line breaks and tabs, a body over the limit is refused before it is parsed | `injection.test.ts` (last block), `imports-csv.test.ts`, `limits.test.ts`, and each tool's own tests |
| R8 | No secret in the code, logs, errors or results. Rotation guide below | `secrets.test.ts`, `isolation-gaps.test.ts` (no row values in logs or errors) |
| R9 | 120 requests and 30 searches a minute per user, on top of the 20 writes | `limits.test.ts`, `user-state.test.ts`, `drafts.test.ts` |
| R10 | `audit_log` (migration 0016): who, which tool, when, outcome, how it was confirmed. Never what was asked or answered. The Worker may add rows and not change or delete them. Owners and admins read it with `list_audit_log` | `audit.test.ts` |
| R11 | Already in place; the order form's new question is covered too | `widgets/test/untrusted-text.test.tsx` |
| R12 | Already in place | `events-webhook.test.ts`, `cimd.test.ts` |
| R13 | Already in place | `security.test.ts`, `auth.test.ts` |

## Scopes: what `requireScopes` checks, and what it leaves to us

**It checks** that each scope a tool names is in the verified token, as exact text, before the tool's code runs. If one is missing, the answer is HTTP 403 with `WWW-Authenticate: Bearer error="insufficient_scope"` and the scope to ask for, so the app can send the user to sign in again.

**It leaves to us:**

- **The token itself.** `requireMcpAuth` checks the signature, issuer, audience and expiry first.
- **The role.** A scope says what the *app* may try. Whether the *person* is an owner or admin is read from the membership table on every request, by `resolveTenant` and each admin tool.
- **Whose data.** The tenant router and row-level security.
- **Other methods.** It covers only `tools/call`, `resources/read` and `prompts/get`. `missingMethodScopes` in `src/scopes.ts` covers `tasks/*`, `events/*` and `skills/*`.

| Answer | Means |
| --- | --- |
| 401 | No valid token for this server. Sign in |
| 403, `insufficient_scope` | A valid token without the scope. Sign in again and allow it |
| 403, forbidden | No longer a member of this company |
| A tool error, "Forbidden (403)" | A member, with the scope, but not an owner or admin |
| 429 | Too many requests. Wait a minute |

## Confirmations: what the seal is bound to

`createRequestStateCodec` signs the state with HMAC-SHA256 and `CONFIRMATION_KEY`. This is the whole text our `bind` function returns (`bindingOf` in `src/confirm.ts`), with sorted keys:

```json
{"args":{"customer_email":"aisha.khan@example.com","lines":[{"product":"Stapler","quantity":2}],"order_ref":"HS-2001"},
 "company":"<orgId from the token>","summary":"Create order HS-2001 dated …, total 25.00: …",
 "tool":"create_order","user":"<userId from the token>","v":1,"word":"HS-2001"}
```

- Only an HMAC tag of that text travels, so the seal shows no ID or argument. In clear it holds a random number (for single use), whether it was given out for a form or as a token, and its expiry.
- It lasts **5 minutes** and works **once**. Used numbers are kept in the user's own Durable Object until they would have expired.
- The **summary** is in it. If a price changes between the question and the answer, the old yes no longer counts.
- `create_order` and `submit_draft` make the question by really saving the order inside a transaction and rolling it back, so the total shown is the total saved.

| Tool | The user types |
| --- | --- |
| `create_order` | the order number |
| `submit_draft` | the order number, or SUBMIT if it has none yet |
| `clear_draft` | the order number, or CLEAR |
| `remove_member`, `invite_member` | the email address |
| `bulk_import_orders` | IMPORT |
| `approve_report` | PUBLISH |
| `add_policy_document`, only when it replaces one | the document's ID |
| `update_company_playbook`, only when it replaces items | REPLACE |
| `start_sales_report`, `generate_sales_report`, only when it takes 25% or more of the month's report months | REPORT |

**Not asked**, because the next call can undo them or they change nothing that is kept: `update_company_settings`, `set_sales_target`, `add_to_draft`, starting a report that takes a small share of the plan, cancelling one, subscribing to events.

## Secrets and how to rotate them

None is in the code, and Claude never sees a value: run these in your own terminal, in this folder. To make one: `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.

| Secret | Kept in | How to replace it | What it does to users |
| --- | --- | --- | --- |
| `CONFIRMATION_KEY` | Worker secret, `.dev.vars` | `npx cf workers secrets update CONFIRMATION_KEY` | Questions open at that moment must be asked again |
| `BETTER_AUTH_SECRET` | Worker secret, `.dev.vars` | `npx cf workers secrets update BETTER_AUTH_SECRET`, then empty the token signing keys it encrypts: `npx cf d1 raw <AUTH_DB id from cloudflare.config.ts> --sql "DELETE FROM jwks"` | Everyone signs in and connects again |
| `STRIPE_SECRET_KEY` (test mode) | Worker secret | Roll it in the Stripe Dashboard, then `npx cf workers secrets update STRIPE_SECRET_KEY --worker learn-mcp-step-20` | Nobody can start a payment in between |
| `STRIPE_WEBHOOK_SECRET` (test mode) | Worker secret | Roll it on the webhook's page in Stripe, which keeps the old one valid for a while, then the same command with its name | None: Stripe sends again what was refused |
| Token signing keys | D1, table `jwks`, encrypted | The `DELETE FROM jwks` above. A new key is made on the next sign-in | The same |
| The connector role's password | Hyperdrive, `.env` | Change it on the Neon branch, then update both Hyperdrive configs. **Steps 15 to 17 share them**, so all three change together | A short interruption |
| The database owner's connection string | `.env` only, never the Worker | Reset the password in the Neon console, update `.env` | None |
| `CLOUDFLARE_API_TOKEN` | A git-ignored file | Roll it in the Cloudflare dashboard, update the file | None |
| A webhook's signing secret | The subscriber's Durable Object | The client subscribes again with a new one | None |
| A user's tokens | Their app | Remove the app's connection, or remove the member: membership is checked on every request, so it works at once | That user only |

If one leaks: replace it first, then look at `list_audit_log` and the Worker's logs for what was done with it.

## Billing (step 20)

| Attack | What stops it |
| --- | --- |
| A member upgrades, or opens the payment page for, the company | The role is read from D1 on every request, for the tool and for the `/plans` page |
| A forged event, or a real one sent again later | Stripe's signature over the exact bytes, at most 5 minutes old. Live-mode events are ignored |
| An event whose metadata names another company | Metadata is never read. The company comes from the session recorded when the server made it, through `company_of_checkout`, which returns one company ID and nothing else |
| The same event twice, or an old one late | Its ID is stored in the same transaction as the change, and nothing older than the last change counts. A cancelled subscription never comes back |
| Many calls at once to slip past a limit | One Durable Object per company checks and takes in one step |
| Cancelling after queueing a lot of work | Every import batch and report step reads the plan again before it acts |
| "I have paid" in the chat, or the address Stripe sends the browser back to | Neither changes anything. Only the webhook does |
| Another site opening a payment with the user's cookie | `/plans/open` accepts requests from its own page only |
| A live key by mistake | The code sends nothing unless the key is a test key |

Stripe gets the plan's price and nothing about the company or person: no ID, name or email. The customer types their own email on Stripe's page. `test/billing.test.ts` proves each row.

## What is still a risk

- **The database function in 0017 runs as the owner,** so it can see every company's payment pages. It takes a session or subscription ID, returns one company ID, and only the Worker's role may call it.
- **Sign-up is free, so are the Free plan's limits.** One person can make several companies and get each one's allowance. A real product would limit that at sign-up.

- **The two-call fallback trusts the model to ask.** Where an app shows no forms, the server makes sure nothing happens on the first call, and that the second call matches it exactly. It can't see whether a person was shown the question in between. A form is stronger, because the person types into it themselves. To be sure there too, keep the app's own "ask before using this tool" setting on.
- **Prompt injection isn't solved.** An AI can still be talked into reading things, summarising wrongly, or one of the reversible changes listed above.
- **The request and search limits are approximate.** Cloudflare counts them per data centre. The write limit is exact.
- **The audit row is added just after the answer.** If the database is down at that moment, the row is lost and an `audit_failed` line is logged. Rows for background jobs go in with the change itself, so they can't be lost.
- **The audit log is never trimmed.** There is no retention rule yet.
- **Webhook signing secrets** are encrypted by Cloudflare's storage, not by us as well.
- **Sign-up is open and emails aren't verified by sending one** (a step 4 decision). An invitation still needs a verified address.
