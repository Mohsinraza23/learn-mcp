Live `/mcp` URL: https://learn-mcp-step-11.mr934586.workers.dev/mcp

# Step 11 notes: Per-User State with Durable Objects

**Done when:** the deployed server keeps each signed-in user's draft order and write rate limit in their own `UserState` Durable Object, named `org:<orgId>:user:<userId>` from the verified token and never from tool input; `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft` build a draft over several messages and turn it into exactly one order in Neon; every write tool allows at most 20 calls per user per minute and refuses more with a clear time to retry; an alarm clears a draft left untouched for 24 hours; the `/mcp` handler stays stateless; it is used in Claude; all the tests pass, including the cross-tenant suite; and the reflection is added.

## Resources

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-11` (deployed version `2508bdcf`) |
| Durable Object | class `UserState`, bound as `USER_STATE`, migration tag `v1` (`new_sqlite_classes`) |
| D1 (sign-in) | `learn-mcp-step-11-auth`, both auth migrations applied |
| KV (settings and playbook cache) | `learn-mcp-step-11-settings`, bound as `SETTINGS` |
| Neon, development and tests | branch `step-08-dev` (tests make their own throwaway databases) |
| Neon, production | the **step-10** branch, through step 10's Hyperdrive configs (see Known limits) |
| Hyperdrive | `learn-mcp-step-10-db` (`neondb`) and `learn-mcp-step-10-enterprise-db` (`stockroom_enterprise`), as `stockroom_app`, caching off, checked with `wrangler hyperdrive get` |

`compatibility_date` is `2026-12-06`, not the step's UTC date (2026-12-08): the workerd that comes with wrangler 4.170.0 refuses later dates.

My company on the deployed server (`Zmb1…HXil`, shared tier) holds a copy of Harbor Street Supplies, seeded with step 10's `db:seed:step10` (embeddings come with the copy): 4 customers, 4 products (all with a description and an embedding), 9 sales, 13 lines, 3 policy documents with 16 embedded passages, its settings and its playbook. `/mcp` answers `401` with a `WWW-Authenticate` header when there is no token.

## How UserState is named, and why

`userStateFor()` in `src/user-state.ts` gets the object with `env.USER_STATE.getByName(tenantObjectName(tenant))`, which gives `org:<orgId>:user:<userId>`. Both IDs come from the request's tenant context, which `src/tenant.ts` builds from the verified access token and a fresh membership check in D1. No tool takes a company or user as input, and the strict input schemas refuse an `org_id` or `user_id` argument.

- **Why from the token, never from input:** a Durable Object name is an address. If a tool built it from an argument, anyone could reach another user's draft or use up their rate limit just by naming them.
- **Why the company is in the name:** the same user ID in two companies gets two separate objects, so a person in two companies has two drafts and two limits, and nothing crosses the company line. `test/tenancy/user-state.test.ts` proves it, and each part of the name is URI-encoded so a `:` inside an ID can't make two names collide.
- **The `/mcp` handler stays stateless:** `createMcpHandler` is still created once and builds a new server for each request. The object holds application state for a *person*, not an MCP session. The old `McpAgent` pattern tied one Durable Object to each MCP session, so a new chat, a reconnect, or a second client started with empty state. Here every Worker copy, every chat and every client reaches the same draft and the same count.

## The draft flow

The draft lives in the object's own SQLite storage (tables `draft`, `draft_lines`, `rate_hits`), not in Neon.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `add_to_draft` | Sets any of the order number, customer email, day and products. Each line *sets* that product's quantity; 0 removes it. Up to 50 products | writes, not destructive, idempotent |
| `view_draft` | Shows the draft, what is still missing, and when it expires | read-only |
| `clear_draft` | Throws the draft away | destructive, idempotent |
| `submit_draft` | Turns the draft into an order with the existing `create_order` logic, then clears it | writes, not destructive, idempotent |

Each change runs in one synchronous storage transaction with no `await` inside, so two calls at the same moment are handled one after the other and a change is all or nothing.

## No order is ever created twice

`src/drafts/submit.ts`:

1. `beginSubmit` locks the draft and fixes its order number: the user's `order_ref`, or a new `D-` plus 12 hex characters. Every retry gets the same number until the draft is cleared, and `add_to_draft` is refused while it is locked, so a retry is always the same order.
2. `createOrder` saves the order and its lines in one Neon transaction. The `UNIQUE (org_id, order_ref)` constraint refuses a second order with that number, even when two submits run at the same moment.
3. If the number is taken (`DuplicateOrderRefError`), `readOrder` reads that order back. If it is this draft (same customer, same products and quantities), an earlier call saved it: `submit_draft` reports it with `already_saved: true` and saves nothing new. If it is a different order, nothing is saved and the draft is unlocked so the user can choose another number.
4. Only after the order exists is the draft cleared (`finishSubmit`). The worst case is a draft left behind, which the next `submit_draft` finishes, never a second order.
5. An input problem (unknown customer or product) unlocks the draft so it can be fixed. An unknown failure (a timeout) keeps the lock, so the retry the model is told to make uses the same number.

Proved in `test/drafts.test.ts`: two `submit_draft` calls at the same moment save exactly one order (one reports `already_saved`), and a submit that fails *after* the order is saved, while clearing the draft, is finished by the retry with no second order.

## The rate limit and the rolling window

Every write tool (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`) first calls `takeToken()` on the user's object, through `rateLimited()` in `src/rate-limit.ts`. Tools that only read aren't counted.

- **A rolling window, not a fixed minute:** the object keeps the time of each allowed call from the last 60 seconds. A call is allowed if there were fewer than 20; otherwise it is refused, and the wait is how long until the oldest of those leaves the window. Refused calls aren't counted, so a user is back in as soon as one place frees up. My Claude test showed this: calls 1 to 3 were spread out, so call 24 was refused with a 2-second wait, and call 25, which came after that, went through.
- **Exact under simultaneous calls:** the count and the insert run in one synchronous transaction in the one object for that user, so two calls can't both take the last place. `test/user-state.test.ts` fires 35 truly simultaneous calls and exactly 20 get through; `test/drafts.test.ts` fires 25 simultaneous `add_to_draft` calls through the Worker, exactly 20 change the draft, and `create_order` and `update_company_settings` are then refused too.
- **A recoverable error:** the refusal says nothing was changed, gives the seconds to wait and the time to try again, and says read tools still work. Cloudflare's rate-limiting binding wasn't used because its counts are approximate and kept per location.

## The alarm

Every change to the draft sets the object's alarm to 24 hours later (one alarm per object, so it replaces the old one). When it runs, `alarm()` clears the draft if it really hasn't changed for 24 hours, or sets the alarm again for the new time if it has. An alarm runs at least once and is retried if it throws, so it catches its own errors and sets a new alarm in five minutes instead of using up the retries. Clearing or submitting the draft deletes the alarm.

When no requests arrive, Cloudflare takes the object out of memory after a short while. Its SQLite storage and its alarm stay. When the alarm time comes, Cloudflare starts the object again just to run `alarm()`, so a forgotten draft is still cleaned up with nobody calling. An object with no draft and no alarm costs nothing while idle.

## Tests

All pass, run in batches on the `step-08-dev` branch (each run in its own throwaway databases):

| Batch | Result |
| --- | --- |
| New: `test/user-state.test.ts`, `test/drafts.test.ts`, `test/tenancy/user-state.test.ts` | 19 of 19 |
| `test/tenancy/` (cross-tenant, lifecycle, policy search, skills, widgets, user state) with drafts and user state | 85 of 85 (cross-tenant's tool list updated, then 26 of 26) |
| Auth, CIMD, company tools, create order, data matrix, db, embeddings | 109 of 109 (data matrix's tool list updated and rerun) |
| Flat sales, isolation gaps, migrator, normalized, orders, policies, policy tools, query check, retrieval eval | 110 of 110 |
| Roles, sales, security, skills, tenant router, tenant, tools | 133 of 133 (tools' tool list and annotations updated and rerun) |
| Widgets | 13 of 13 |

**Tenant isolation:** `test/tenancy/user-state.test.ts` gives the same user ID in two companies two different objects, with no shared draft or rate limit, and checks through the Worker that one user sees nothing of another's draft and that naming another company or user in the arguments is refused. The cross-tenant suite now covers the four draft tools in both directions.

## Changes I made, and why

- **Step 11 uses step 10's Hyperdrive configs and database.** The free plan allows 10 Hyperdrive configs and steps 6 to 10 use 9. I didn't delete an earlier step's configs while it is being graded. Step 11 adds no Neon migration, so step 10's schema is exactly what it needs (details under Known limits). The `learn-mcp-step-11-db` config created first was deleted.
- **`create_order` tells a duplicate number apart.** It now throws `DuplicateOrderRefError` (still an `OrderInputError`, so `create_order` answers exactly as before), and `readOrder` reads an order back by its number, so `submit_draft` can recognise its own earlier save.
- **Every write tool is rate-limited, not just the new ones.** Stockroom's problem was a script hammering the write tools, so the limit covers all nine.
- **`add_to_draft` sets quantities instead of adding to them.** The same call twice leaves the same draft, so a retried call can't double a quantity, and a mistake is fixed by setting the right number (0 removes a product).
- **The tests that list every tool were updated on purpose**, so a new tool can't skip them: data matrix, tools (with `clear_draft` as destructive and the three draft writes as writes) and cross-tenant.
- **Test stand-ins:** `test/fakes.ts` gives tests that build the server directly a `userState` that allows every write and has no draft; the real object is tested in its own files.

## Client support

- **Claude:** works. A draft built over several messages and submitted, and the rate limit, were tested in Claude.
- **ChatGPT:** not tested (see Known limits).

## Known limits

- **ChatGPT skipped:** my ChatGPT plan does not allow custom MCP servers, so step 11 was not tested there and there is no `chatgpt.png`.
- **Step 11 shares step 10's Hyperdrive configs and database.** The Cloudflare free plan allows 10 Hyperdrive configs per account, and steps 6 to 10 already use 9, so the step 11 Worker uses `learn-mcp-step-10-db` and `learn-mcp-step-10-enterprise-db`, and so the step-10 Neon branch.
  - **Why it is safe:** step 11 adds no Neon migration (its new state lives in the Durable Object). Its companies come from its own D1, so their `org_id`s are new, and forced row-level security (`stockroom_app` has no `BYPASSRLS`) keeps their rows apart from step 10's. Each Worker trusts only tokens from its own D1, so neither can ask for the other's companies.
  - **What it costs:** orders saved through step 11 land on the step-10 branch, as other companies' rows. The `step-11` Neon branch isn't used by the deployed Worker, and the `db:*:step11` and `embed:step11` scripts still point at it, so to seed a step 11 company I used step 10's `db:seed:step10`. A later step that changes the schema needs its own configs, which means freeing a slot first.
- **Product names are checked only on submit.** `add_to_draft` doesn't look products up in Neon, so a misspelt name is reported by `submit_draft`, with the catalog names to choose from; the draft is kept to fix.

## Screenshots

- `claude.png`: the end of a draft order built over several messages in Claude: `submit_draft` creates order `D-FBF514FBC47F` for Bilal Ahmed (Stapler 2 × 12.50, Desk organizer 1 × 18.00, total 43.00), and the draft is cleared.
- `claude-rate-limit.png`: a load test of 25 `add_to_draft` calls in a row in Claude. Calls 21 to 23 succeed, call 24 is refused with "Rate limit reached … Nothing was changed by this call. Try the same call again in 2 second(s) …", and call 25 succeeds as the rolling window frees a place.

## Reflection
1. What I learned: a Durable Object gives each user one consistent place for state, so a draft survives between messages and a rate limit counts exactly, while the /mcp handler stays stateless.
2. What was hard: the free plan's limit of 10 Hyperdrive configs. I got past it by sharing step 10's database, because step 11 adds no tables and row-level security keeps the companies apart.
3. What I will learn next: background work with queues (step 12), and recording my step 8 and step 10 defence videos.