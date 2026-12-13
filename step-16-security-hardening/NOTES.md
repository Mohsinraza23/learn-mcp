Live `/mcp` URL: https://learn-mcp-step-16.mohsinrazaai90.workers.dev/mcp

# Step 16 notes: Security hardening

**Done when:** no tool that can't be undone does anything before the person says yes, and a yes that is missing, changed, expired, used twice or from another user or company is refused; a token does only what its scopes allow; background work checks the person's rights right before it writes; an instruction hidden in a customer or product name can't cause a write; every tool call is in the audit log; every risk in `SECURITY.md` has a passing test; the confirmations, the audit log and a refused call have been tried in Claude on the deployed server; and the reflection is added.

The threat model, fixes, proving tests, secret rotation and remaining risks are in [SECURITY.md](SECURITY.md).

## Resources

| Resource | Name |
| --- | --- |
| Cloudflare account | The second free account, shared with steps 14 and 15 |
| Worker | `learn-mcp-step-16` |
| Rate limiters, new in this step | `MCP_LIMITER` (namespace 1601) and `SEARCH_LIMITER` (1602) |
| Worker secrets | `BETTER_AUTH_SECRET` (set by me) and `CONFIRMATION_KEY` (new, generated and never shown) |
| D1 (sign-in) | `learn-mcp-step-16-auth`, both auth migrations applied |
| KV | `learn-mcp-step-16-settings` |
| Queues | `learn-mcp-step-16-order-imports`, `learn-mcp-step-16-sales-events`, and a `-dlq` for each |
| Workflow | `learn-mcp-step-16-sales-report` |
| Hyperdrive | **Shared with step 15:** `learn-mcp-step-15-db` and `learn-mcp-step-15-enterprise-db` |
| Neon, development and tests | branch `step-08-dev` (tests make their own throwaway databases) |
| Neon, production | **Shared with step 15:** branch `step-15`, because the project is at its branch limit |
| Neon migration | `db/migrations/0016_audit_log.sql` (adds one table) |

This step still uses `wrangler.jsonc` and `npx wrangler`, like my earlier steps. `compatibility_date` is the latest the installed runtime accepts.

## Decisions

- **A form where the app has one, two calls where it doesn't.** Both use the same seal. A form is stronger, because the person types into it themselves.
- **The order is really saved, then rolled back, to write the question.** So the total in the question is the total that would be saved, not an estimate.
- **The summary is part of the seal.** If a price changes between the question and the yes, the yes no longer counts.
- **Ask only when something is lost for good.** A new policy document isn't confirmed, and replacing one is. Too many questions teach people to click yes.
- **A scope limits the app; the role limits the person.** Both are checked, so neither can stand in for the other.
- **The audit log holds no names, emails or order contents**, so reading it never leaks what it protects.

## Tests

- 45 Worker test files, 704 tests, and 25 widget tests, all passing on 2026-12-13 and 14. They were run file by file against throwaway Neon databases. Files that failed on dropped connections were run again.
- New files: `confirm`, `scopes`, `authority`, `injection`, `audit`, `limits` and `secrets`.

## In Claude, on the deployed server (2026-12-14)

| What I did | What happened | Screenshot |
| --- | --- | --- |
| Asked Claude to invite a made-up email address | The server asked me to confirm before doing anything. Claude showed it as a form | |
| Declined | Nobody was invited, and nothing was changed | `claude-confirm.png` |
| Asked again and confirmed | The invitation was created | |
| Asked for the audit log | It shows the declined attempt and the confirmed one ("confirmed with the form"), with no email address in it | `claude.png` |
| Reconnected with the order and company scopes unticked, and asked again | The invitation was refused | `claude-refused.png` |
| Ran the injection tests (`npx vitest run test/injection.test.ts`) | All 9 passed: an instruction in a customer or product name caused no write | `injection-test.png` |

## Known limits

- **ChatGPT was skipped.** My plan does not allow custom MCP servers, so there is no `chatgpt.png`. The server uses only standard MCP, and an app without forms gets the two-call version, which the tests cover.
- **The two-call fallback is weaker than a form.** The server makes sure that the first call does nothing and that the second matches it exactly. It can't see whether the AI really asked the person in between. In a form, the person types the answer themselves.
- **Second Cloudflare account.** Steps 14 to 16 run in my second free account, so this URL has a different subdomain from my earlier steps.
- **Step 16 shares step 15's database and Hyperdrive configs**, because my Neon project is at its branch limit. Migration 0016 only adds a table, so step 15 keeps working. Each step has its own sign-in database and makes its own company IDs, so the companies stay apart. A change to the shared database password affects both steps.
- The other remaining risks are at the end of [SECURITY.md](SECURITY.md).

## For anyone upgrading from step 15

- Apps must connect again: tokens from step 15 are for another server, and they carry no Stockroom scopes.
- The order form shows a "Check this order" page with a Confirm button before it saves.

## Reflection

1. What I learned: a server must enforce its own rules and not trust the model; every token is checked for issuer, audience and expiry, each tool has its own scope, and destructive actions ask the user through a sealed, short-lived confirmation.
2. What was hard: making a stateless server ask for confirmation safely. I got past it by sealing the request state with an HMAC bound to company, user, tool and arguments, with a short expiry and single use.
3. What I will learn next: testing, evals and observability (step 17), and reading the OWASP prompt injection guide more deeply.