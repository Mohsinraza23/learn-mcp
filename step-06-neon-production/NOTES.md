https://learn-mcp-step-06.mr934586.workers.dev/mcp

**Done when:** the Worker reaches the step-06 branch only through Hyperdrive (caching off) as the least-privilege `stockroom_app` role, Claude can page through my company's orders, summarize them and create an order, row-level security is forced on every business table, the data matrix and the query check pass and each caught its planted bugs, and step-06-done is pushed.

# Step 06 notes: Production data tools on Neon

Step 5's three read-only tools now run in production shape. The Worker connects through **Hyperdrive** instead of opening its own connection to Neon, and signs in as `stockroom_app`, a role that can read the business tables and add orders and nothing else. Every query runs inside `forTenant()`, which sets the company from the verified token for row-level security. Three new tools: `list_orders` (keyset paging with filters), `get_sales_summary` (by month, product or customer) and `create_order` (one transaction, order and lines together).

## Status

- [x] Deployed as `learn-mcp-step-06`, with the Hyperdrive config `learn-mcp-step-06-db` (caching disabled) pointing at the step-06 branch as `stockroom_app`.
- [x] Migrations 0001 to 0006 applied to step-06 and step-06-dev (`db:status` shows 0 pending on both).
- [x] Works in claude.ai: paging, summaries and creating an order (see Screenshots).
- [x] Typecheck passes; `npm test` passes, 15 files and 219 tests, including the data matrix and the query check.
- [ ] ChatGPT: not tested (see Known limits). There is no `chatgpt.png`.

## Run, test and deploy

```powershell
npm run db:status:step06              # which migrations have run on the step-06 branch
npm run db:migrate:step06             # apply the pending ones
npm run db:connector:prime:step06     # a throwaway stockroom_app password, before the console reset
npm run db:seed:step06 -- --org <id>  # copy Harbor Street Supplies into my company
npm run typecheck
npm test                              # a throwaway database on step-06-dev, as stockroom_app
npm run deploy
```

The same `db:*` scripts end in `:dev` for the step-06-dev branch.

## Two branches, two roles

| | step-06-dev (development) | step-06 (production) |
| --- | --- | --- |
| Who uses it | `npm run dev`, `npm test` (a throwaway database per run) | the deployed Worker, through Hyperdrive |
| Owner role (migrations, seed) | `DEV_DATABASE_URL` in `.env` | `STEP06_DATABASE_URL` in `.env` |
| Connector role `stockroom_app` | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in `.env` | only inside the Hyperdrive config `learn-mcp-step-06-db` |

The **owner** runs migrations and can change the schema. The **connector**, `stockroom_app`, is what the Worker signs in as. Migration `0005_connector_role.sql` creates it with SQL rather than in the Neon console, because a console-made role joins `neon_superuser` and gets BYPASSRLS, which would skip every row-level security policy. It can read the business tables and add orders (`INSERT` on `sales` and `sale_lines`) and nothing else: no schema changes, no `UPDATE`, `DELETE` or `TRUNCATE`. `test/roles.test.ts` fails if `rolbypassrls` (or any other extra power) is ever true, and tries each forbidden action for real.

### Giving stockroom_app a password (once per branch)

The password never goes through this chat, a migration or SQL history:

1. `npm run db:connector:prime:dev` (or `:step06`) sets a random throwaway password that nobody sees. Neon's console can only reset a role that already has a password.
2. In the Neon console: open the project, choose the branch, go to **Roles**, find `stockroom_app` and press **Reset password**. Neon generates a new password and shows it once.
3. Build its **direct** connection string (Connect dialog, branch, role `stockroom_app`, database, **Connection pooling off**).
   - **step-06-dev:** paste it into `.env` after `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=`.
   - **step-06:** paste it only into `npx wrangler hyperdrive create learn-mcp-step-06-db --connection-string="…" --caching-disabled`, then put the printed id in `wrangler.jsonc`. Don't save it anywhere else.

## What pooling changes

**Before (step 5).** Every tool call opened a brand-new connection to Neon: DNS, TCP, TLS and a password check, several round trips across the world, before the first query. Each Worker request could run in a different copy of the Worker, so there was no way to keep a connection warm, and a burst of requests meant a burst of new connections, up to Neon's connection limit.

**Now.** The Worker still opens one connection per transaction, but to **Hyperdrive**, which runs next to the Worker in Cloudflare's network. Hyperdrive keeps a small pool of warm, already signed-in connections to Neon and hands each transaction one of them. The expensive setup happens once per pooled connection, not once per tool call, and many Worker requests share a few database connections, so Neon's limit stops being the ceiling.

**What it costs us.** A pooled connection is shared, one transaction at a time. Whatever a query leaves on the connection (a `SET`, a temporary table, a session variable) can still be there for the **next** user's transaction. So the server keeps no session state on a connection: anything per request, such as the company row-level security filters on, is set with `set_config(..., true)` **inside the transaction**, and ends with it (book lesson 19.9).

**Why query caching is off.** Hyperdrive can cache the results of read queries, keyed on the query's text and parameters. Our queries rely on the company set inside the transaction, which isn't part of that text. Company A and company B could send exactly the same `SELECT`, and a cache that doesn't see the company would hand B the answer it saved for A. Writes don't clear it either. So the Hyperdrive config is created with `--caching-disabled`.

**Locally there is no Hyperdrive.** `npm run dev` and `npm test` connect straight to the step-06-dev branch with the connector string from `.env`: the same role and rights, without the pool or the cache.

## Row-level security (migration 0006)

Every table with an `org_id` column (the six normalized tables and the four in `staging`) has row-level security **enabled and forced**, with one policy for **all roles**:

```sql
USING      (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true))
```

- **The company is set per transaction.** `forTenant(identity, fn)` in `src/db.ts` opens a transaction, runs `set_config('app.tenant_id', $1, true)` with the company from the verified token (as a parameter), runs the tool's queries and commits. Every tool goes through it. The `true` means the setting ends with the transaction, so a pooled connection never carries it into the next request.
- **No company, no rows.** `current_setting(..., true)` is NULL when nothing was set, and `org_id = NULL` is never true, so a query outside `forTenant` sees nothing (it fails closed).
- **Why FORCE, and why a policy for all roles.** Without FORCE, the owner of a table skips its policies. With FORCE and a policy only for `stockroom_app`, the owner would match no policy and see nothing at all, which would break the seed and migration scripts. So the policy is for every role, and the owner's scripts set the company with the same `setTenant()` helper. The seed copies a demo company in two phases in one transaction: it acts as the demo company to read, then as the new company to write.
- **On Neon the owner role (`neondb_owner`) has BYPASSRLS**, which wins over FORCE. That is why the scripts setting the company matters as a habit and for any owner without it. It is also why the test checks can read across companies as the owner.
- **The company is in every key.** `staging.flat_sales` was keyed on `row_no` alone, a number shared by all companies. It is now keyed on `(org_id, row_no)`, and the 1NF table's link to it includes `org_id`.

### What row-level security doesn't cover (lesson 19.10), and how each gap is closed

| Gap | Closed by | Checked in |
| --- | --- | --- |
| "Not found" could tell another company's row from a missing one | The tools never say whose row it is: `create_order` gives the same message for another company's customer or product as for one that doesn't exist | `test/data-matrix.test.ts` (compares the two messages) |
| A `SECURITY DEFINER` function runs with its owner's rights and skips the policies | The connector can EXECUTE none; new functions get no `EXECUTE` for PUBLIC by default | `test/isolation-gaps.test.ts` |
| A view that isn't `security_invoker`, or any materialized view, reads as its owner | The connector can read none | `test/isolation-gaps.test.ts` |
| `TRUNCATE` ignores row-level security | Revoked from both the owner and `stockroom_app` | `test/isolation-gaps.test.ts` |
| Logs and errors can quote rows (a duplicate key's `detail` names the values) | `describeError()` logs only the error's kind, SQLSTATE code, constraint and table; the model gets a fixed message | `test/isolation-gaps.test.ts` (a real duplicate-key error) |

## Which check catches which bug

Three bugs were planted one at a time, run against the tests, shown failing, then removed (each file was put back byte for byte):

| Planted bug | Data matrix (`test/data-matrix.test.ts`) | Query check (`test/query-check.test.ts`) |
| --- | --- | --- |
| 1. The `sales` policy's `WITH CHECK` is `true` | **Fails:** acting as company A, inserting a row for company B was accepted | Doesn't look at writes |
| 2. `list_orders` runs its query outside `forTenant` (no company set) | **Fails:** the positive control, `expected [] to have a length of 9`: A got none of its own orders | Doesn't look at how tools connect |
| 3. `list_orders` has no `org_id = $1` in its WHERE clause | **Passes (all 31 tests)**: it can't see this bug | **Fails:** `list_orders … returned company B's "Usman Tariq"` |

**Why the matrix catches 1 and 2.** It acts as one company through the real connector role, against every table (found in the catalog) and every tool, and it checks both sides. It checks that no other company's rows come back and that a row for another company can't be written. It also has a positive control: that company's **own** rows must come back. Without that control, bug 2 would pass, because a query that sees nothing also shows no other company's rows.

**Why the matrix can't catch 3.** Through the connector, row-level security still filters the rows, so a query that forgot its own `org_id` filter returns exactly the right answer. The bug only shows up on the day a policy is dropped, a new table ships without one, or the query runs as a role that bypasses policies. Then nothing stands between companies.

**Why the query check does.** It runs each tool's own query functions (every question, comparison, list filter and summary, `describe_schema`, and `create_order`'s lookups) with company A's ID, as the owner. The owner has BYPASSRLS, and `SET LOCAL row_security = off` makes Postgres raise an error if any policy would still apply. Each run is inside a transaction that is always rolled back. With the policies out of the way, the `WHERE org_id = $1` filters are the only thing keeping company B out, so a missing filter shows up as B's rows. The two checks are two separate guards, the policy and the query, and each one tests that its own guard holds without the other.

## Changes I made

- **The connector role is created without naming `NOBYPASSRLS`.** My first migration spelled out `NOSUPERUSER NOREPLICATION NOBYPASSRLS`, and Postgres refused: only a role that holds an attribute such as BYPASSRLS or REPLICATION may name it, even to say NO, and Neon's owner role doesn't hold them all. `CREATE ROLE`'s defaults are already the least privilege, so migration 0005 now relies on them, then stops with an error if `stockroom_app` ever has superuser, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION, or belongs to another role. `test/roles.test.ts` checks the same thing from the catalog and tries each forbidden action for real.
- **The role is made in SQL, not in the Neon console.** A console-made role joins `neon_superuser` and gets BYPASSRLS, which would skip every policy.
- **Its password never went into SQL.** `scripts/connector-password.ts` sets a throwaway one that nobody sees, and I reset it in the Neon console. Neon warns that `ALTER ROLE ... PASSWORD` text can land in `pg_stat_statements`.
- **`staging.flat_sales` is keyed on `(org_id, row_no)`.** `row_no` alone was one number shared by every company. Once the seed set the company, it could no longer see other companies' row numbers and collided with them. The company now goes in every key, and the 1NF table's link includes `org_id` too.
- **The seed copies in two phases.** It acts as the demo company to read, then as the target company to write, in one transaction. No statement reads one company and writes another.
- **New functions aren't callable by everyone.** The first `ALTER DEFAULT PRIVILEGES ... IN SCHEMA` couldn't remove PUBLIC's global EXECUTE, so 0006 uses the global form.
- **Logs and errors carry no row data.** `describeError()` replaces logging the raw error everywhere (tools, the connection listener, the personal-company warning). A Postgres `detail` quotes the row, for example the duplicate key's values.
- **Hyperdrive query caching is off.** The cache is keyed on the query text, and the company is set by `set_config`, so the same `SELECT` from two companies would share a cached answer.
- **The planted-bug results.** I planted each bug, saw the expected test fail, then removed it. `cmp` confirmed each file was restored byte for byte:
  - **Bug 1**, a policy with `WITH CHECK (true)`: the data matrix failed (`LEAK: the sales row for B was accepted`).
  - **Bug 2**, a query outside `forTenant`: the data matrix failed (`expected [] to have a length of 9 but got +0`).
  - **Bug 3**, no `org_id = $1` in `list_orders`: the data matrix passed all 31 tests and the query check failed (`returned company B's "Usman Tariq"`).
- **Two of my own test expectations were wrong at first.** The catalog names come back as `public.sales`, not `sales`, and "Stapler" isn't in the largest-orders answer. I fixed the expectations, not the code, and no check was weakened.
- **The first deploy returned 500 on every request.** `BETTER_AUTH_SECRET` wasn't set on `learn-mcp-step-06`, and the server refuses to start with a missing or weak secret. Once I set it with `wrangler secret put`, `/mcp` answered 401 without a token and both OAuth metadata pages loaded.

## Known limits

- **ChatGPT was skipped.** My ChatGPT plan doesn't allow adding a custom MCP server, so the server is tested in Claude only.
- **The `neondb_owner` role has BYPASSRLS on Neon.** It skips every policy, even with FORCE. So the Worker never connects as the owner. It reaches Neon only through Hyperdrive as `stockroom_app`, and only the migration, seed and password scripts use the owner string, from the git-ignored `.env`.
- **The no-company check isn't shown in the Neon SQL Editor.** `SET ROLE stockroom_app` is refused there (42501): the owner is a member of the role but not allowed to switch to it. Instead, the data matrix test proves it on step-06-dev. As the real connector, a transaction that never sets the company sees 0 rows in all ten tables.
- **The step-06 `stockroom_app` password was rotated.** It was exposed in a chat, so I reset it in the Neon console and updated the Hyperdrive config's connection string. The old password no longer works.
- **The seed is run by hand.** A new company starts with no sales until someone runs `npm run db:seed:step06 -- --org <id>`.

## Screenshots

- [`claude.png`](claude.png): Claude paging through my company's 9 orders, three at a time over three pages. It adds them up to 460.25, which matches the server's total.
- [`claude-create.png`](claude-create.png): after `create_order`, my orders listed again. HS-2001 (2 units of Stapler and 1 Desk organizer, 43.00) is at the top and appears once, so the duplicate attempt added nothing. That makes 10 orders, worth 503.25.
- [`hyperdrive.png`](hyperdrive.png): the metrics for `learn-mcp-step-06-db` after the Claude session. 39 queries went through Hyperdrive, with 0 cache hits, 7 counted as "cache disabled", 27 inside transactions and 0 errors.

## Reflection
1. What I learned: row-level security makes the database itself keep each company's rows apart, but a query that forgets its org_id filter can hide behind it, so the queries need their own separate check.
2. What was hard: Neon's owner role has BYPASSRLS and a database password ended up in a chat. I got past it by connecting the Worker as a separate stockroom_app role and rotating the password straight away.
3. What I will learn next: how to run one MCP server for many companies safely (step 7), and I will answer this step's practice questions on my own.