https://learn-mcp-step-07.mr934586.workers.dev/mcp

**Done when:**
- One deployment serves a shared-tier company and a dedicated-tier company. Every request's company, user, role and tier come from the token and a fresh D1 membership check, never from tool input.
- Each company's queries reach only its own database: the shared one through `HYPERDRIVE`, and the enterprise one through `TENANT_DB_ENTERPRISE`.
- The cross-tenant suite in `test/tenancy/` passes in both directions with the rest of `npm test`.
- TENANCY.md records the comparison, the decision and the results.
- step-07-done is pushed.

# Step 07 notes: Multi-tenancy

Step 6's sales server, made multi-tenant by design:
- **One tenant context per request.** `src/tenant.ts` builds `{ orgId, userId, role, tier, requestId }` from the verified token, plus one D1 query that re-checks membership and role and reads the company's tier.
- **A tenant router.** `src/tenant-router.ts` sends shared-tier companies to the shared Neon database and an enterprise company to its own database, with row-level security in both.
- **Five new company tools:** `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member` and `remove_member`.
- **A cross-tenant suite** that proves no company reaches another.

The decision record is [TENANCY.md](TENANCY.md).

## Status

- [x] Deployed as `learn-mcp-step-07`, with the Hyperdrive configs below, both with caching disabled and both connecting as `stockroom_app` (no BYPASSRLS):
  - `learn-mcp-step-07-db` (binding `HYPERDRIVE`) → the `neondb` database on the step-07 branch
  - `learn-mcp-step-07-enterprise-db` (binding `TENANT_DB_ENTERPRISE`) → the `stockroom_enterprise` database on the same branch
- [x] `/mcp` answers 401 without a token. The protected-resource metadata and the authorization-server metadata (`/.well-known/oauth-authorization-server/api/auth`) both load.
- [x] Neon migrations 0001 to 0007 are applied to both databases on step-07 and on step-07-dev, with 0 pending.
- [x] D1 migrations 0001 and 0002 are applied to the remote `learn-mcp-step-07-auth`.
- [x] Forced row-level security is on every table with an `org_id` column, in both databases.
- [x] Typecheck passes. `npm test` passes: 20 files and 314 tests, including the 34 cross-tenant tests.
- [x] Works in claude.ai, as a shared-tier company and as a dedicated-tier company (see Screenshots).
- [ ] ChatGPT: not tested (see Known limits). There is no `chatgpt.png`.

## Resources for this step

| What | Name | Used by |
| --- | --- | --- |
| Neon branch (production) | `step-07`: databases `neondb` (shared) and `stockroom_enterprise` (dedicated) | the deployed Worker, through Hyperdrive |
| Neon branch (development) | `step-07-dev`: the same two databases | `npm run dev`, `npm test` (throwaway databases per run) |
| D1 sign-in database | `learn-mcp-step-07-auth` | users, companies, members, invitations, and the `tenants` table |
| KV namespace | `learn-mcp-step-07-settings` (binding `SETTINGS`) | the settings cache, keys `org:<orgId>:settings` |
| Hyperdrive | `learn-mcp-step-07-db`, `learn-mcp-step-07-enterprise-db` | caching disabled, `stockroom_app` |

## Run, test and deploy

```powershell
npm run auth:migrate:step07              # D1 migrations on the remote sign-in database
npm run db:tenant-dbs:create:step07      # create any missing dedicated database (never drops one)
npm run db:migrate:all:step07            # every Neon migration, on the shared and each dedicated database
npm run db:status:all:step07             # what has run where
npm run db:seed:step07 -- --org <id> --from harbor
npm run db:seed:step07 -- --org <id> --from cedar --binding TENANT_DB_ENTERPRISE
npm run db:set-tier:step07 -- --org <id> --tier dedicated --binding TENANT_DB_ENTERPRISE
npm run auth:verify-email:step07 -- --email <address>   # before an invitation can be accepted
npm run typecheck
npm test
npm run deploy
```

The same scripts end in `:dev` for the step-07-dev branch and the local D1. A foreground terminal command is capped at 10 minutes, so I ran the full suite in five batches of files.

## Which database each company reached

On the deployed server:
- **Company A** (`u41YEPSzWpCcDpMHiexdxep1QXAePPlt`, Harbor copy) is on the shared tier.
- **Company B** (`qLnGlcgEctdKDbTPJVZCncBUmnbbUDbh`, Cedar copy) is on the dedicated tier.

The `tenants` table in the remote D1 holds one row:

| org_id | tier | database_binding |
| --- | --- | --- |
| `qLnGlcgEctdKDbTPJVZCncBUmnbbUDbh` | dedicated | TENANT_DB_ENTERPRISE |

Rows for each company, in every table with an `org_id` column, counted as the owner on the step-07 branch:

| Table | `neondb`: A | `neondb`: B | `stockroom_enterprise`: A | `stockroom_enterprise`: B |
| --- | --- | --- | --- | --- |
| public.companies | 1 | 0 | 0 | 1 |
| public.company_settings | 1 | 0 | 0 | 1 |
| public.categories | 3 | 0 | 0 | 4 |
| public.customers | 4 | 0 | 0 | 5 |
| public.products | 4 | 0 | 0 | 4 |
| public.sales | 9 | 0 | 0 | 9 |
| public.sale_lines | 13 | 0 | 0 | 11 |
| staging.flat_sales | 11 | 0 | 0 | 10 |
| staging.sale_lines_1nf | 13 | 0 | 0 | 11 |
| staging.sale_lines_2nf | 13 | 0 | 0 | 11 |
| staging.sales_2nf | 9 | 0 | 0 | 9 |

Each database holds only its own company's rows. Both databases also hold the two demo companies from migration 0001 (see Known limits).

## Changes I made

- **The tenants registry lives in D1, not in Neon.** My first version read a `tenants` table in the shared Neon database on every request.
  - That was a second round trip before any tool ran, even `tools/list`.
  - Locally it added about a second per request, and pushed the full suite from 675 s to 944 s, past its timeout. A Neon hiccup also turned `tools/list` into a 503.
  - D1 is already read on every request to re-check membership and role, so I joined `tenants` into that same query. The tier costs nothing extra, and the router knows which database to open before it opens one.
  - The CHECK that allows only `TENANT_DB_*` binding names, and the router's refusal to fall back to the shared database, both stayed.
  - The Neon migration that had made the table ran only on step-07-dev and was never committed, so I removed it there by hand. TENANCY.md has the full reasoning.
- **The two Hyperdrive ids were swapped, and I caught it before deploying.** I gave the ids to `wrangler.jsonc` the wrong way round. Before deploying, `wrangler hyperdrive get` showed that the id I'd given for `HYPERDRIVE` pointed at `stockroom_enterprise`, and the other at `neondb`. Deployed like that, every shared-tier company would have read and written the enterprise database. I swapped them and checked again that each config has caching disabled, the step-07 direct host, the `stockroom_app` user and the right database. Only then did I deploy.
- **Fixes to the cross-tenant tests (none was a leak).** The suite's first run had 8 failures:
  - 3 came from a bad marker. I'd used "Aisha Khan" as text only company A's data contains, but the Cedar demo data has a customer with that name too. I now use names only A has.
  - 2 came from the test's own input. The test flagged the other company's order number in the `create_order` answer, but the test had sent that number itself. The check now ignores text the test sent.
  - 2 were stopped too early. The test helper didn't send the `Mcp-Name` header for `resources/read`, so the transport refused the request with `-32020` before the server saw it. The helper now sends the URI there, and the server answers "method not found" (`-32601`), which is the real check.
  - 1 was a dropped Neon connection.
- **Other test fixes.** In `isolation-gaps`, I fixed an expected order: `companies` sorts before `company_settings`.
- **The data matrix got faster.** Its "every table" test ran two transactions per table and company, 22 in all once `company_settings` became the 11th table, and it timed out at 30 s. It now reads every table in one transaction per company. That checks the same thing, since row-level security applies per statement, with a tenth of the round trips.
- **A damaged settings cache can't break a call.** Reading KV with the `"json"` type threw on a corrupt entry. The store now reads text, parses it safely and validates it with Zod, and falls back to Neon if anything is wrong.

## Known limits

- **ChatGPT was skipped.** My ChatGPT plan doesn't allow adding a custom MCP server, so the server is tested in Claude only.
- **Optional SSO (prompt 6) was skipped for time.** No company has its own identity provider. Invitations need an operator to verify the invitee's email first (see TENANCY.md, section 4).
- **The two-company picker test wasn't run on the deployed server.** The test suite covers a user in two companies (they can't connect to a company they don't belong to, and they can connect to each of their own), but only in the Workers test runtime. I didn't check a picker loop on the live server.
- **The dedicated database shares the branch.** On the free plan, `stockroom_enterprise` is a second database on the same Neon branch as `neondb`. It proves the router, the second Hyperdrive config and the migrations across databases. It doesn't give the enterprise company its own compute, restore or region. In production, each enterprise company should get its own Neon project.
- **Demo rows are in every database.** Migration 0001 puts the two demo companies in each database it runs on, including `stockroom_enterprise`. They'd need removing before a real enterprise company's data goes in.
- **Invitations go unused until someone verifies an email by hand.** The server sends no email, so an operator runs `auth:verify-email` after confirming the person holds the inbox.

## Screenshots

- [`claude.png`](claude.png): Claude connected as user 1, company A (shared tier). It lists its own 9 Harbor orders (HS-1001 to HS-1009, worth 460.25). Asked for order CL-501, which is company B's, it finds nothing. Asked to list the orders of company B by its ID, it refuses: no tool takes a company ID, and this connection works only in company A.
- [`claude-company-b.png`](claude-company-b.png): Claude connected as user 2, company B (dedicated tier). It lists its own 9 Cedar orders (CL-501 to CL-509, worth 134.45). Asked for order HS-1002, which is company A's, it finds nothing and explains that the connection sees only company B.

## Reflection
1. What I learned: one deployment can serve many companies safely when the company comes only from the token, membership is checked on every request, and each company's data goes to its own database through one router.
2. What was hard: slow Neon connections broke test runs, and the two Hyperdrive ids were swapped. I got past it by running tests in batches and checking every config with wrangler hyperdrive get before deploying.
3. What I will learn next: search by meaning with pgvector (step 8), and practising the defence video.