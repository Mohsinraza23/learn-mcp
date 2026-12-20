# TENANCY.md: how Stockroom keeps companies apart

**Status:** decided 2026-12-07 (step 07). Change it only with a new dated entry at the end, never by editing the decision in place.

**The ask.** Stockroom is signing many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. One deployment of `learn-mcp-step-07` must serve them all, and a single leak between them would end the business.

**Sources.** [Neon: multitenancy](https://neon.com/docs/guides/multitenancy) (updated 2026-10-09); book lessons [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/), [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/), [19.12](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/), [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [18.13](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/proving-the-sign-in-keeps-companies-apart/), [18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/), and field-guide checklists [F7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/field-guide-business-data-and-retrieval/#f7-the-multi-tenant-data-checklist) and [F9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/field-guide-securing-connectors/#f9-the-multi-tenant-sign-in-checklist).

## 1. The three models

| | Shared schema + RLS (pool) | Schema per tenant (bridge) | Database or Neon project per tenant (silo) |
| --- | --- | --- | --- |
| **What separates companies** | Every row carries `org_id`. Row-level security is forced on every business table and compares `org_id` with `app.tenant_id`, set for one transaction only. | One set of tables per company in its own Postgres schema. The connection's `search_path` decides which set a query reads. | A separate database. In Neon's recommended form it is a separate *project*, with its own compute. The connection's target decides. |
| **Isolation** | Strong if every lock holds: forced RLS, a connector role without `BYPASSRLS`, the company as `$1` in every query, and the company set in one place from the token. **Fails closed**: a forgotten filter or a missing company shows zero rows (19.7, 19.9). Weak spots are what RLS doesn't cover: keys, counts, errors, logs, `SECURITY DEFINER`, views, `TRUNCATE` (19.10). | No SQL boundary between schemas inside one database. A wrong or forgotten `search_path` reads another company's tables. **Fails open.** RLS isn't built in. | The strongest wall: no query can reach another database. But a routing bug sends the whole call to the wrong company's database. **Fails open** unless RLS is also kept inside (see section 2). |
| **Cost per extra company** | A few rows. No new infrastructure. | A set of tables. Thousands of schemas strain the Postgres catalog (19.7). | A database, or a project with its own compute. Neon scales idle projects to zero, so quiet tenants cost little. The Launch plan includes 100 projects and Scale 1,000. Each database also needs its own Hyperdrive config, and its own connection limits apply (19.7). |
| **Migrations** | One numbered migration, run once. | The same migration once per company, so schemas can drift. | The same migration once per database, with drift risk and partial failures. It needs a runner that walks every tenant database and reports each one. Neon's example generates one CI workflow per project. |
| **Noisy neighbours** | One compute for everyone. A heavy company slows the rest, so it needs per-company limits, query timeouts and pagination. | Same as shared: one database, one compute. | **Project:** its own compute, so a spike in one tenant doesn't touch the others (Neon). **Database inside a shared project:** still shares that project's compute. |
| **Backups and restore** | Neon restores a whole branch to a point in time. Restoring *one* company means restoring to a side branch and copying that company's rows back. | Same branch-level restore. Neon says this model limits per-tenant point-in-time restore. | **Project:** restored on its own, without touching the fleet (Neon). It can also have its own backup schedule, such as `pg_dump` to S3. **Database inside a shared project:** restored with everyone on the branch. |
| **Compliance, export and deletion** | One region for everyone. Export means reading through the policies with the company set. Deletion means deleting by `org_id` and proving zero rows remain (19.11). Deleted rows survive in point-in-time history until the restore window passes. | Copy or drop one schema. Still one region. | Its own region per project, which suits a contract that keeps data in one country. Export or delete means copying or dropping one database or project. It's the easiest model to explain to an enterprise auditor. |
| **Operations** | Simplest: one connection, one migration path, one test database. | More complex than shared and no cheaper than separate databases (Neon). | One Hyperdrive config, one migration target and one backup job per tenant, plus a tenant router. |

**What the sources recommend.** Book lesson 19.7 says to start every company in shared tables, and to move one out only for a reason you can write down: a contract requirement, a size that slows others, or its own backup schedule. Neon calls shared tables a good starting point. Where it's possible, Neon prefers a project per tenant, for full isolation, per-tenant restore and per-region compliance. Neon generally doesn't recommend a schema per tenant for SaaS.

## 2. Decision

1. **Shared tier (default): shared schema with row-level security**, as built in steps 5 and 6. Every company starts here.
   - All locks stay on: forced RLS with `USING` and `WITH CHECK`, `stockroom_app` without `BYPASSRLS`, the company set with `set_config(..., $1, true)` in one helper, the company as a parameter in every query, `org_id` in every key, and Hyperdrive caching off.
2. **Enterprise tier: a dedicated Neon database for one company**, behind a tenant router.
   - It sits behind its own Hyperdrive config, with caching off and the `stockroom_app` role.
   - In production that database lives **in its own Neon project**. That's what delivers the reasons a company pays for: its own compute (no noisy neighbours), its own point-in-time restore and its own region.
   - A second database inside the shared project would only add a wall. It shares the compute and the restore with everyone.
   - **What this build uses (Neon free plan, 2026-12-07):** a second database, `stockroom_enterprise`, on the same branch as the shared database (`neondb`). It was created on step-07-dev first, then on step-07 for the deployed Worker.
     - This proves the router, the second Hyperdrive config, the migrations across databases and RLS in a dedicated database.
     - It does **not** give the enterprise company its own compute, restore or region. Both databases share the branch's compute and its point-in-time history.
   - **Production should use a separate Neon project per enterprise company.**
     - Its database is then the one named in `src/tenant-databases.ts`, and its Hyperdrive config points at that project.
     - `scripts/migrate.ts --all` would then need that project's own owner string, instead of the shared branch's string with another database name.
   - **Demo rows.** The migrations put the two demo companies' rows into every database, so `stockroom_enterprise` holds them too. In a real enterprise database those fixture rows don't belong. Remove them before a real company's data goes in, or move the demo data out of the migrations.
3. **Schema per tenant: rejected.**
   - It fails open on a wrong `search_path`, and it strains the catalog.
   - It needs per-tenant migrations, yet gives neither separate compute nor separate restore.
   - It brings the costs of the silo model without its benefits, and Neon advises against it.
4. **The same migrations everywhere, RLS included.**
   - A dedicated database runs the same numbered `db/migrations` as the shared one, so it also has `org_id` columns, forced RLS and `stockroom_app`.
   - The router still calls `forTenant` and sets the company in it.
   - A routing bug that sent company A's call to company B's database would therefore find zero rows, not B's data. The silo model then fails closed like the pool model.
   - Tools never know which tier they run on.
5. **Where the tier comes from.**
   - A `tenants` table (`org_id`, `tier`, `database_binding`) in the **D1 sign-in database**, beside Better Auth's `member` table, says which tier a company is on. (Prompt 4 first put it in Neon; see "Why the tenants registry lives in D1" below.)
   - No row means the shared tier.
   - The binding name points to a Hyperdrive binding in `cloudflare.config.ts`. A CHECK allows only `TENANT_DB_*` names, so no table ever stores a connection string.
6. **Moving a company to the enterprise tier needs a written reason.** The reasons:
   - a contract that demands its own database, region or backups
   - a size that slows the others
   - its own sign-in, which needs no database move on its own (see section 4)

   The move:
   1. Create and migrate its database.
   2. Export its rows through the policies.
   3. Load them in one transaction.
   4. Run the cross-tenant suite.
   5. Switch the `tenants` row in D1 (`npm run db:set-tier:<target>`).
   6. Delete its rows from the shared tables and prove zero remain.

## 3. Rules every tier keeps (from 18.10, 18.12, 19.9, 19.10)

- **One source for the company.** It comes only from the verified token's `org_id` claim, chosen at consent. It never comes from a tool input, a header, the URL or anything the model writes. No tool takes an `org_id` or `user_id`.
- **Fresh rights on every request.** Membership and role are re-read on every request, so a removal or demotion works on the next call, not when the token expires.
- **One switch.** Changing company means reconnecting. No tool switches the company a token speaks for.
- **The company in every name.**
  - Every name the server stores under starts with the company, built by the tenant helpers: KV keys, cache entries, Durable Object names and log fields (`org:<orgId>:…`).
  - Page cursors carry the company and user, and are refused for anyone else.
- **Identical not-found.** "Not found" reads the same for another company's row and for no row at all.
- **Logs without data.** One log line per tool call: request, company, user, tool, outcome, duration. Never the token, inputs, rows, SQL or connection strings.
- **Background work carries the company.** Every queue message, Workflow run, task and event carries a `TenantEnvelope` (`orgId`, `userId`, `requestId`). The handler re-checks it before touching data.

## 4. Accepted limits

- **Timing hints.** Response times may differ slightly between companies. Accepted at Stockroom's size, as in 19.10.
- **Restoring one shared-tier company.** It needs a side-branch restore and a copy back. Accepted. An enterprise contract that needs its own restore buys the enterprise tier.
- **Invitations need a verified email, and the server can't verify one.**
  - The server sends no email. An invitation therefore proves nothing about who holds the inbox it names, and the link `invite_member` returns is passed on by the admin, by hand.
  - So an invitation is accepted only by a **signed-in user whose email matches it and is verified**. Better Auth's organization plugin checks the match; `requireEmailVerificationOnInvitation: true` (`src/auth/config.ts`) makes it check verification too. Anyone else gets a 403 on `/accept-invitation`.
  - Nothing in this server can verify an email. Sign-up leaves every address unverified, so until an operator acts, **no invitation can be accepted**. The operator confirms the person holds the inbox outside Stockroom, then runs `npm run auth:verify-email:<target> -- --email <address>`. Accepted for now. The fix is real email (a verification link) or single sign-on (optional prompt 6), where the company's identity provider vouches for the address.
- **Invitation and removal writes bypass the plugin's own hooks.** The plugin's invite and remove endpoints need a signed-in browser session, and an MCP call carries an OAuth token instead. So `src/company.ts` writes through Better Auth's database adapter (same tables), and repeats the rules we rely on: the company is `tenant.orgId`, the caller must be an owner or admin, only an owner invites or removes an admin, owners can't be removed, and nobody removes themselves. Any plugin hooks or membership limits we add later must be repeated there too.
- **A cleared settings cache can be stale elsewhere for up to 60 seconds.** `update_company_settings` writes Neon, then deletes `org:<orgId>:settings` from KV. KV is eventually consistent: other Cloudflare locations may serve their cached copy for up to 60 s after the delete. The same location reads the new values at once. Accepted: settings change rarely. A cached copy lives at most 5 minutes (`SETTINGS_TTL_SECONDS`), and is ignored if it doesn't parse.
- **Calls refused by input validation write no log line.** The MCP SDK checks a call's arguments against the tool's schema before the handler runs. A call with a bad or unknown argument (an `org_id`, say) gets its error from the SDK and never reaches `recoverable()`, which writes the line. Accepted for now. Such a call reads no data, and the request still passes the token and membership checks first. To close it, wrap `registerTool` itself.
- **Per-company sign-in is not built.** Optional prompt 6 (linking an enterprise company's own identity provider to its organization with the SSO plugin) was skipped for time. Every company signs in with email and password, and invitations depend on the operator's email check above. When it is built, it stays independent of the company's data tier.

## 5. Where the server touches company data, and how each gets the tenant context

**Today (copied from step 6).** `serveMcp` (`src/index.ts`) calls `resolveIdentity` (`src/identity.ts`) after `requireMcpAuth`. That reads `org_id` from the token and the caller's current role from D1, and builds `Identity { userId, orgId, role, isAdmin }`. The MCP handler factory hands it to every tool through `ToolDeps`.

**The plan.**
1. A new `src/tenant.ts` replaces `Identity` with `TenantContext { orgId, userId, role, tier, requestId }`.
2. It is resolved **once per request** in `serveMcp`. `orgId` comes from the token, `role` from the D1 membership, `tier` from D1's `tenants` table in the same query, and `requestId` from `crypto.randomUUID()`.
3. It is frozen, and passed to the server factory and from there to every tool, resource and prompt handler.
4. `src/db.ts` becomes the tenant router: `database.forTenant(ctx, work)` picks the Hyperdrive binding for `ctx`'s tier and still sets the company per transaction.

| # | Where | What company data it touches | How it gets the company today | Plan |
| --- | --- | --- | --- | --- |
| 1 | `src/index.ts` `serveMcp`, `src/identity.ts` | D1 `member` (membership, role) | Token `org_id` and `sub`; role read from D1 per request | Becomes `resolveTenant()` in `src/tenant.ts`. Adds `tier` (from `tenants`, default shared) and `requestId`. Still answers 403 for a non-member. Negative tests: a removed member, a demoted admin, a tool argument naming another company. |
| 2 | `src/auth/config.ts` organization picker, `customAccessTokenClaims` | D1 `member` | Lists only the user's own memberships and seals the chosen one into `org_id` | No change in principle. This is where the company enters the token. Keep its refusal of a company the user doesn't belong to. |
| 3 | `src/auth/config.ts` `ensureCompany` (personal company at sign-up) | D1 `organization`, `member` | The new user's own ID | A new company has no `tenants` row (so it is shared tier) and no settings row. `get_company_settings` must give a clear "not set up" message, never another company's or a silent default (18.12 rule 7, 19.11). |
| 4 | Tool `describe_schema` | Neon row counts per table | `forTenant(identity)` plus `org_id = $1` | `forTenant(ctx)` through the router, keeping `$1 = ctx.orgId`. |
| 5 | Tool `answer_business_question` | Neon sales | Same | Same. |
| 6 | Tool `compare_designs` | Neon `staging.flat_sales` and the normalized tables | Same | Same. `staging.flat_sales` is migrated into every tenant database too. |
| 7 | Tool `list_orders` and its cursor | Neon orders | `forTenant(identity)`. The cursor holds only a date and an ID, with **no company or user**. | Same routing. The cursor gains `org` and `user` fields (with a version) and is refused with "start again from page one" if either differs from `ctx` (18.12 rule 4). |
| 8 | Tool `get_sales_summary` | Neon sales | Same as 4 | Same as 4. |
| 8a | Step 19: tool `get_sales_kpis` | Neon sales and `company_sales_targets` | (new) | Same as 4: `forTenant(ctx)`, with `$1 = ctx.orgId` in both queries. Its figures name no customer or product. |
| 9 | Tool `create_order` (write) | Neon `sales`, `sale_lines` | `forTenant(identity, …, { write: true })` | Same, through the router. Unknown customers and products already read the same whether they are another company's or nobody's, because RLS hides the other company's rows. A test will keep it that way. |
| 10 | Tool `list_company_members` (admin) | D1 `member`, `user` | `listMembers(identity.orgId)`, `identity.isAdmin` | `listMembers(ctx.orgId)`, admin check on `ctx.role`. |
| 11 | New tool `list_my_companies` | D1 `member`, `organization` | (new) | Lists `ctx.userId`'s memberships only, marks `ctx.orgId` as current, and tells the user to reconnect to switch. |
| 12 | New tools `get_company_settings`, `update_company_settings` (admin) | Neon `company_settings` (RLS) and KV cache | (new) | Read through `forTenant(ctx)` and cached in KV under `tenantKey(ctx, "settings")`, which is `org:<orgId>:settings`. An update writes Neon, then deletes that key. |
| 13 | New tools `invite_member`, `remove_member` (admin) | D1 `invitation`, `member` via Better Auth's adapter | (new) | The company comes from `ctx.orgId`, the admin check from `ctx.role`, never from input. A removed member is refused by row 1 on their next call. |
| 13a | Step 10: tool `update_company_playbook` (admin) and the **skills** `monthly-sales-review` and `company-playbook` | Neon `company_playbooks` (RLS, migration 0011) and KV cache | (new) | The playbook is read and written through `forTenant(ctx)` and cached under `tenantKey(ctx, "playbook")`. The skill source is built per request from `ctx`: the shared skill for everyone, the playbook skill only from the caller's own row, under the same URI for every company. Every `skills/list`, `skills/get` and skill `resources/read` result is `cacheScope: "private"`. Admin text is shown only JSON-quoted under a "Company data" heading. Proved by `test/tenancy/skills.test.ts`. |
| 14 | MCP **resources** | none since step 5 | n/a | Any future resource handler gets `ctx` from the same factory. URIs never contain a company. Caller-dependent results carry `cacheScope: "private"` (step 10). |
| 15 | MCP **prompts** | none since step 5 | n/a | Same as resources. |
| 16 | **Workers KV** | none bound since step 5 | n/a | A new settings namespace for this step only (`learn-mcp-step-07-settings`), keys only through `tenantKey(ctx, …)`. |
| 17 | **Logs**: `src/errors.ts` `recoverable` | Error kind only | No company, user or request in the line | One structured line per tool call: `{ requestId, orgId, userId, tool, outcome, durationMs }`, plus the `describeError` fields on failure. Never inputs, results, rows, SQL or tokens (18.12 rule 6, 19.10). |
| 18 | Logs: `src/db.ts` connection and close warnings, `src/auth/*` CIMD and sign-up logs | No company data | n/a, they run outside a tool call or before the tenant is known | Keep them free of company data. Where a `ctx` exists, add its `requestId` so a line can be matched to its call. |
| 19 | `scripts/migrate.ts` | Every Neon database (owner role) | One target at a time (`dev`, `step07`) | Adds a run across every tenant database: the shared one and each dedicated one. It stops on the first failure and reports the status of each. |
| 20 | `scripts/seed-demo.ts` | One company's demo rows (owner role) | `--org <id>` and `setTenant` | Unchanged for the shared tier. For a dedicated company it seeds that company's own database. |
| 21 | Later steps: Durable Objects, Queues, Workflows, Tasks, Events | (steps 11 to 15) | n/a | `tenantObjectName(ctx)` for Durable Object names, and a `TenantEnvelope { orgId, userId, requestId }` on every message, run, task and event. The handler re-checks membership and role before each consequential action. |

**Built in prompt 3 (2026-12-07).**
- **`src/tenant.ts`** replaces `src/identity.ts`. It holds:
  - `resolveTenant()`, which returns a frozen `TenantContext { orgId, userId, role, tier, requestId }`. Membership and the role are read from D1 on every request.
  - `isAdmin()`.
  - `tenantKey()`, `tenantObjectName()`, and `TenantEnvelope` with `tenantEnvelopeSchema`.
- **Tier.** It comes from a `TierLookup`. Until prompt 4 adds the `tenants` table and the router, it always answers `shared`. (Prompt 4 replaced the lookup with the D1 query below.)
- **Rows 1, 4 to 10 and 17 are done.**
  - Every tool gets `deps.tenant`.
  - All seven tools refuse unknown arguments, including `list_company_members`, which used to drop them silently.
  - The `list_orders` cursor (version 2) carries `o` (company) and `u` (user) and is refused for anyone else.
  - `recoverable(tenant, …)` writes one `tool_call` line per call: `requestId`, `orgId`, `userId`, `tool`, `outcome` (`ok`, `refused` or `failed`) and `durationMs`.
- **Tests.** `test/tenant.test.ts` holds the helpers' unit tests and three negative tests through the real Worker: a removed member's token, a demoted admin calling an admin tool, and tool arguments naming another company or user.

**Built in prompt 4 (2026-12-07).**
- **D1 migration `migrations/0002_tenants.sql`.**
  - It creates `tenants (org_id PK, tier, database_binding)` in the D1 sign-in database. `org_id` references Better Auth's `organization`, so a row for an unknown company is refused, and deleting a company deletes its row.
  - CHECKs pair `dedicated` with a binding name and `shared` with none, and allow only names matching `^TENANT_DB_[A-Z0-9_]{1,40}$` (spelled with `GLOB`, because SQLite has no regular expressions), never a connection string.
  - No tool writes it. Only the operator script `db:set-tier` does.
- **The router, `src/tenant-router.ts`.**
  - `resolveTenant()` reads the caller's role and the company's placement in **one D1 query** (`member` LEFT JOIN `tenants`) on every request. No member row means no row at all, so a stranger's token never learns a company's tier.
  - `placementFrom()` checks the row before trusting it. A D1 error or a nonsensical row answers 503. It never guesses the shared tier.
  - The router then sends a shared-tier company to `HYPERDRIVE` and a dedicated one to its `TENANT_DB_*` binding.
  - A dedicated company whose binding the Worker doesn't have fails the call. It **never** falls back to the shared database.
- **The registry, `src/tenant-databases.ts`.** It lists each dedicated database: `TENANT_DB_ENTERPRISE` → `stockroom_enterprise`.
- **The scripts.**
  - `npm run db:tenant-dbs:create:<branch>` creates a missing dedicated database. It never drops one.
  - `npm run db:migrate:all:<branch>` and `db:status:all:<branch>` migrate the shared database and then each dedicated one. They stop at the first failure, then read D1's `tenants` table and refuse a binding that isn't in the registry.
  - `npm run db:set-tier:<target>` writes a company's row in D1 through the Cloudflare CLI: `:dev` the local D1 that `npm run dev` uses (which talks to step-07-dev), `:step07` the remote D1 of the deployed Worker. It checks the company exists and moves no data.
  - `npm run auth:migrate:dev` and `auth:migrate:step07` apply the D1 migrations, locally or remotely.
  - `db:seed:<branch> -- --binding TENANT_DB_ENTERPRISE` seeds a dedicated company's own database.
- **Tool code is unchanged.** It still calls `database.forTenant(tenant, …)`. `src/sales/` mentions no tier, binding or Hyperdrive.
- **Tests: `test/tenant-router.test.ts`.**
  - Unit tests: routing, no fallback, and rejecting bad rows.
  - End to end: a dedicated company is served from its own database, and its rows and new orders live only there. The shared company is served from the shared one. Neither sees the other.
  - A dedicated company with an unconnected binding gets an error, not an empty list, but still gets `tools/list`, which opens no Neon database.
  - The dedicated database has 10 of 10 tables with forced RLS. A call that reached the wrong database sees 0 rows.
  - D1's CHECKs refuse connection strings and malformed bindings, a tier without its binding (or the reverse), and a row for an unknown company.
  - `test/tenant.test.ts`: a move between tiers takes effect on the next request, and a non-member's refusal never mentions the tier.
  - Each test run now makes two throwaway databases (`test_…` and `test_…_ent`).

**Why the tenants registry lives in D1.**
- **The first version** put `tenants` in the shared Neon database (migration `0007`) and read it in `serveMcp` on every request.
  - That was a second round trip, to a second database, before any tool ran, even `tools/list`, which needs no business data.
  - Locally, with no Hyperdrive pool, it added about a second to each request. The full suite went from 675 s to 944 s, and timed out.
  - A Neon hiccup turned even `tools/list` into a 503.
- **D1 is already read on every request**, to re-check membership and role. Joining `tenants` to that query gives the tier at no extra cost, and keeps `tier` in the context as prompt 3 asks.
- **The router knows which database to open before it opens one.** A dedicated company never touches the shared database at all, and a shared-tier company opens exactly one connection.
- **It is control-plane data, not business data.** Which database a company lives in sits naturally beside who belongs to the company. Nor does it belong in a dedicated database, which can't say where it lives itself.
- **What we gave up.**
  - Neon's row-level security doesn't apply in D1. It isn't needed: no tool can write D1's `tenants`, the only query that reads it is keyed by the verified user and company, and it returns nothing to a non-member.
  - A company's tier and its data now live in two systems. That changes nothing in practice: the move (section 2) already switches the tier row as a separate, final step.
- **Neon migration `0007_tenants.sql` was removed.** It had run only on step-07-dev (`neondb` and `stockroom_enterprise`), never on step-07, and was never committed. So on step-07-dev, `public.tenants` was dropped and version 7 deleted from `schema_migrations`, as a one-off, by hand. Both databases are back at 0006. The usual rule, "never delete a migration that has run", protects databases others share; this one had reached no one else.

**Built in prompt 5 (2026-12-07).** Rows 11, 12, 13 and 16 are done.
- **`list_my_companies`** (read-only) lists the user's own memberships from D1, marks this connection's company, and says how to switch: reconnect and choose the company. No tool switches the company a token speaks for, and no tool takes or returns a company ID.
- **Settings** (`src/settings.ts`, Neon migration `0007_company_settings.sql`).
  - `company_settings (org_id PK, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)`, with forced RLS. `stockroom_app` may `SELECT`, `INSERT` and `UPDATE` it, never `DELETE` or `TRUNCATE`. No foreign key to `companies`, so a company with no sales data can still set its settings. The demo companies get settings rows, copied by the seed.
  - Applied to both step-07-dev databases (`neondb` and `stockroom_enterprise`), and later to both step-07 databases before the deploy.
  - `get_company_settings` (any member, read-only) says "not set up" when there is no row, never a default. It caches in KV namespace `learn-mcp-step-07-settings` (binding `SETTINGS`) under `tenantKey(ctx, "settings")`.
  - `update_company_settings` (owners and admins, idempotent) takes any of the three fields (all three the first time), locks the row, upserts it through the tenant router, then deletes the KV key.
- **Members** (`src/company.ts`, through Better Auth's adapter, inside the tenant context).
  - `invite_member` (owners and admins; only an owner invites an admin; idempotent) creates an invitation valid for 48 hours, or returns the open one, with a link to `/accept-invitation?id=…`.
  - `/accept-invitation` is a signed-in page that calls the plugin's own `get-invitation`, `accept-invitation` and `reject-invitation` endpoints with the invitee's session (see section 4 for the verified-email rule).
  - `remove_member` (owners and admins; destructive, idempotent) removes by email, cancels the person's open invitations to the company, and refuses to remove an owner, the caller, or (unless the caller is an owner) an admin. "Not found" reads the same for nobody and for another company's member. The removed member's next call is a 403, because `resolveTenant` re-reads membership on every request.
- **Every member gets a clear `Forbidden (403)` tool error** from `update_company_settings`, `invite_member`, `remove_member` and `list_company_members`, and can still read settings and sales.
- **Tests.**
  - `test/company-tools.test.ts`, end to end with real tokens: not set up, partial first update, the KV key set on read and cleared on update, companies' settings and keys kept apart, a damaged cache entry ignored, bad values refused, members' 403s, invite and reuse, admin-invite refused for an admin, the accept page's headers, acceptance refused when the email is unverified or doesn't match, accepted once verified, working in the new company only through a new connection (`connectToCompany`), removal's refusals, and removal ending access on the next call.
  - The data matrix, RLS and role tests now cover `company_settings` too: 11 tables, A can't write or change B's row, and the connector can't delete settings.

**Proof.** `test/tenancy/` holds the cross-tenant suite, and `npm test` runs it with the rest. It uses two companies:
- **A (shared tier):** a copy of Harbor Street Supplies in the shared database.
- **B (dedicated tier):** a copy of Cedar Lane Grocers in its own database (`TENANT_DB_ENTERPRISE`), with a D1 `tenants` row saying so.

Each company has marker text that only its data contains: order numbers, customer names and emails, product names, its org ID and its owner's email. Any leak shows up as one of those markers in the other company's answer.

Every test runs in both directions: A against B, then B against A.

### Cross-tenant results (prompt 7, step-07-dev, 2026-12-07)

| Attempt | How the suite tries it | Result, both directions |
| --- | --- | --- |
| A tool argument naming B | Every tool in `tools/list` (12), called with `org_id`, `organizationId`, `user_id` or `tenant` added | Refused: "Unknown argument(s)" |
| Ordinary reads | Every read tool, with positive controls (own 9 orders, own threshold) | Own data only, no marker of the other company |
| Guessed names and IDs | Search for B's customer and product; read B's customer, product and member | Same answer as for something that doesn't exist |
| Guessed or forged cursors | A cursor encoded with B's org or user is refused. An own cursor aimed at B's sale IDs returns own orders only | Refused, or own data only |
| Guessed order number on a write | `create_order` with B's `order_ref` | Creates A's own order in A's database. B's order and lines are unchanged |
| Settings write | Update own settings | B's settings are unchanged |
| Note, resource and prompt URIs | `resources/list`, `resources/templates/list`, `resources/read` with `note://`, `stockroom://` and `ui://` URIs naming B, `prompts/list`, `prompts/get` with B's ID | `-32601` (method not found): the server has no resources or prompts to reach |
| KV keys | Keys built by `tenantKey`, the list prefix, an encoded ID made to look like a collision, and an entry planted under B's key | Keys start `org:<encoded orgId>:`, nothing collides, and A never reads B's entry |
| A query with its `WHERE` removed | `SELECT *` with no `WHERE` on all 11 business tables, through the router as A, in one transaction | Only A's `org_id`. RLS blocks the rest |
| The query sent to the wrong database | The same query, as A, against B's database | 0 rows from every table (the owner sees B's rows, as a control) |
| Writing B's row | INSERT and upsert of a `company_settings` row with B's `org_id` | Rejected: "new row violates row-level security policy" |
| Switching company | `set-active` to B. Re-authorizing with `organization_id` and `org_id` in the query. Connecting to B through the company picker | Refused. The token's `org_id` is always the user's own, and `list_my_companies` shows only their companies |
| Access after removal | A member added to B sees B's data (control), then is removed with `remove_member` | The next `tools/list` and tool call give 403 "no longer a member". Their own company still works. Reconnecting to B is refused |
| Rejoining after removal | The removed member tries the accepted invitation and a spare pending one | Both refused. Removal cancelled the pending invitation |

`cross-tenant.test.ts` passed 24 of 24 and `lifecycle.test.ts` passed 10 of 10. No attempt reached the other company.

The first run of the suite had 8 failures. None was a leak:
- **3 were the test's own mistake.** It counted the demo name "Aisha Khan" as an A marker, but Cedar's data has a customer of that name too.
- **2 were the test's own mistake.** It flagged the echo of B's order number, which the test itself sent, in A's `create_order` answer.
- **2 were blocked one layer early.** The test helper sent no `Mcp-Name` header for `resources/read`, so the transport stopped the request with `-32020` (header/body mismatch) before it reached the server.
- **1 was a dropped Neon connection** ("Connection terminated unexpectedly").

The markers, the echo check and the helper were fixed, then the suite passed in full.

**Full suite after prompt 7:** 20 files and 314 tests pass, run in five foreground batches:
- data-matrix, normalized, flat-sales, migrator, db: 77
- sales, query-check, create-order, roles: 71
- orders, isolation-gaps, tenant-router: 50
- auth, security, cimd, tools, tenant, company-tools: 82
- the tenancy suite: 34

### On the deployed server (prompt 8, step-07, 2026-12-07)

**Setup.**
- Both Hyperdrive configs were checked with `wrangler hyperdrive get` before the deploy: caching disabled, the step-07 direct host, the `stockroom_app` user, and the right database (`learn-mcp-step-07-db` → `neondb`, `learn-mcp-step-07-enterprise-db` → `stockroom_enterprise`).
- That check caught the two ids swapped in `wrangler.jsonc`. Deployed that way, every shared-tier company would have read and written the enterprise database. RLS would still have kept the companies apart inside it, but the tier would have been wrong for everyone. They were swapped back before the deploy.
- `/mcp` answers 401 without a token, and both metadata pages load.

**Placement.** Company A (`u41YEPSzWpCcDpMHiexdxep1QXAePPlt`) was seeded from Harbor on the shared tier. Company B (`qLnGlcgEctdKDbTPJVZCncBUmnbbUDbh`) was seeded from Cedar in `stockroom_enterprise`, then moved to the dedicated tier. D1's `tenants` table holds one row: B, `dedicated`, `TENANT_DB_ENTERPRISE`.

Rows per company in every table with an `org_id` column, counted as the owner:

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

**In Claude.**
- As company A, Claude listed only A's 9 Harbor orders. It found nothing for B's order CL-501, and refused to list orders "of company B" by its ID.
- As company B, Claude listed only B's 9 Cedar orders, and found nothing for A's order HS-1002.

**Not tested on the deployed server:**
- ChatGPT (the plan doesn't allow custom MCP servers).
- A user in two companies picking each in turn. That is covered only in the Workers test runtime.

## Step 14 (2026-12-12): tasks

- **What a task ID is.** It is the `report_id` and the Workflow instance ID, a random UUID. It is an identifier, not a permission: every `tasks/get`, `tasks/update` and `tasks/cancel` resolves the caller's company and role from the token first, then reads the task through `forTenant(ctx)` under row-level security.
- **Who may use one.** The person who started it may read, answer and cancel it. An owner or admin of the same company may read and cancel it, but not answer for that person. Everyone else (another company, a colleague, a made-up ID) gets the same `-32602` "Task not found".
- **Where it lives.** `report_tasks` (migration 0014, forced RLS, same policy), beside `sales_reports`.
- **Authority at run time.** A report of more than 12 months waits up to 24 hours for its starter's answer. Whatever ends the wait (the answer, `remove_member`, or the time limit), the run re-reads the starter's membership in D1 before it does anything. If it is gone, the task is cancelled with that reason and no sales are read. The sender of the answer is checked twice: in `tasks/update`, and again in the run.
- **Its own account and branch.** Step 14 has its own Cloudflare account, D1, KV, queues and Hyperdrive configs, and its own Neon branch `step-14`.
- **Proved by** `test/report-tasks.test.ts`, the data matrix and the cross-tenant suite.

## Step 15 (2026-12-12): its own resources

Step 15 runs in the same Cloudflare account as step 14 but shares nothing with it: its own Worker, D1, KV, queues, Workflow and Hyperdrive configs, and its own Neon branch `step-15`, made from `step-14`. The tenant rules above are unchanged.

### Events

- **Where the company comes from.** Every Events method and event tool takes it from the verified token. The events take no arguments, so an `org_id` sent to one is refused, and a cursor works only for the person and company it was given to.
- **The outbox.** `event_outbox` and `company_sales_targets` (migration 0015) carry `org_id` under forced RLS, with the same policy as the other tables. The connector may set `published_at` on an event and change nothing else in it.
- **Who receives an event.** The publisher reads the company's current members from D1 for each batch of events and asks only their Durable Objects, named `org:<orgId>:user:<userId>`. No other company's object can be reached from there.
- **Authority at run time.** Right before every send, retries included, the subscriber's membership is read again. If it is gone, nothing is sent and their subscriptions are deleted. `remove_member` also deletes them at once.
- **Queue messages.** A "deliver" message carries the subscriber's envelope and the event's ID, never the payload, the address or the secret. The event is read under the envelope's company, so a forged message that names another company's event finds nothing.
- **The hourly sweep** has no person behind it. It runs as `service:event-sweep`, reads only the list of companies, and queues one message for each; it never opens a company's data itself.
- **Proved by** `test/tenancy/events.test.ts` (both directions, shared and dedicated tier), `test/events.test.ts`, the data matrix and the cross-tenant suite.

## Step 16 (2026-12-13): security hardening

Step 16 has its own Worker, D1, KV, queues and Workflow, in the same account as steps 14 and 15. It **shares** step 15's two Hyperdrive configs and Neon branch `step-15`, because the Neon project is at its branch limit. The companies are apart anyway: each step has its own sign-in database, so it makes its own company IDs, and migration 0016 only adds a table.

- **Confirmations** are bound to the company and the user. One given in company A is refused in company B, for a colleague in A, and for the same person connected to their other company.
- **Scopes** limit the app, never widen the person. The role is still read from D1 on every request.
- **The audit log** (`audit_log`) carries `org_id` under the same forced policy. A company's owners and admins read only their own.
- **Limits** are counted per `org:<orgId>:user:<userId>`.
- **Authority at run time** is now read inside the transaction that writes, after the row is locked, for imports and for every report step.
- **Service identities** hold no membership: `service:event-sweep` only queues messages, `service:import-dead-letters` only marks rows failed.
- **Proved by** `test/confirm.test.ts`, `test/authority.test.ts`, `test/audit.test.ts`, `test/scopes.test.ts`, the data matrix and the cross-tenant suite.

## Step 17 (2026-12-13): testing and observability

Step 17 has its own Worker, D1, KV, queues, rate limiters and Workflow, in the same account as steps 14 to 16. Like step 16 it **shares** step 15's two Hyperdrive configs and Neon branch `step-15`, because the Neon project is at its branch limit. The companies are apart anyway: each step has its own sign-in database, so it makes its own company IDs. Any migration added in this step may only add tables. The tenant rules above are unchanged.

## Step 20 (2026-12-20): billing

Step 20 has its own Worker, D1, KV, queues and Workflow. It **shares** step 18 production's Neon branch and both Hyperdrive configs, as step 19 does. Migration 0017 only adds: three tables and one function.

- **Plans, payment pages and handled events** (`company_plans`, `checkout_sessions`, `stripe_events`) carry `org_id` under the same forced policy. They live in the company's own database: shared, or its dedicated one.
- **Usage** is counted in one Durable Object per company, named `org:<orgId>` by the tenant helper from the verified token. One company's calls can't count against another's.
- **The webhook starts with no company.** `company_of_checkout` gives it one ID, from the shared database or a dedicated one, and it then works as that company like any other code.
- **Queued work carries the plan it started on,** beside the tenant envelope, and checks it again before each batch or step.
- **Proved by** `test/billing.test.ts` (both tiers, both directions), the data matrix and the cross-tenant suite.
