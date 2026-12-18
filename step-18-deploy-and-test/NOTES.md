https://learn-mcp-step-18.mohsinrazaai90.workers.dev/mcp

# Step 18 notes: deploy and test

My notes for step 18. The step's README is the bootcamp's and stays unchanged.

## Environments

| | dev | staging | production |
|---|---|---|---|
| Where | my computer only (`npm run dev`, `npm test`) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Neon | first project, branch `step-08-dev` | project learn-mcp-2, branch `step-18-staging` | project learn-mcp-2, branch `step-18-production` |
| D1, KV, queues, Workflow | local copies | its own | its own |
| Hourly cron | no | no | yes (cron triggers are limited per account on the free plan) |

Everything that differs between them is in `environments.ts`. `cloudflare.config.ts` picks one with cf's `--mode`, and refuses to build or deploy staging or production while any of its IDs is missing. The scripts check the Neon project and branch IDs pinned there before they change anything.

## Things I learned the hard way

- **cf does not create queues on deploy.** The first staging deploy failed with `Queue "learn-mcp-step-18-staging-order-imports-dlq" does not exist`, and nothing was deployed. Each environment's four queues must exist before its first deploy: create the two dead-letter queues first, then the two main queues (`npx cf queues create --queue-name <name>`).
- **The Workflow is the exception: the deploy creates it.** cf has no command to create a Workflow, only to start runs of one, and each existing Workflow belongs to the Worker whose deploy made it.
- **Secrets can't be set before a Worker exists.** `cf workers secrets update` makes a new version of an existing Worker, and a first deploy without the two required secrets is refused. So the first deploy carries them: `npm run secrets:<environment>` makes two random values, passes them to `cf deploy --secrets-file secrets.first-deploy.env` as environment variables (the file holds names only), and checks afterwards that both are listed and `/mcp` answers 401. Nobody ever sees the values, and staging's differ from production's.
- **cf's dry runs prove less than they seem.** `cf deploy --dry-run` passes with no secrets at all and shows `(hidden)` even for an empty value, so it can't show that a secret arrived. That's why the real run checks the deployed Worker.
- **Windows PowerShell 5.1 breaks JSON in arguments.** It strips the double quotes from an argument it passes to a program, and `npx` goes through cmd.exe, which reads characters such as `& | ^ %` in a password as commands. `npm run hyperdrive:create -- <file>` reads the request file and starts cf without a shell.
- **The root branch of learn-mcp-2 is called "production".** It is not the branch the production Worker uses (`step-18-production`). Check the branch picker says `step-18-…` before copying a string or resetting a password.

## CI and releases

`.github/workflows/step-18-ci.yml`: every push that changes this step runs the step 17 checks. A push to `main` then builds staging and production from the same commit (the build job fails unless their code bundles are byte-identical), deploys the staging build, runs the smoke test (`npm run smoke:staging`) and the cross-tenant suite on the step-18-staging branch, and waits for my approval before deploying the production build from the same artifact and smoke-testing it. A build can't be deployed to the other mode: `cf deploy --prebuilt` refuses it, which I checked.

CI never runs migrations, changes secrets or touches production's data, and production's database strings are not in GitHub.

### The staging connector password (2026-12-18)

The staging cross-tenant job connects as the real `stockroom_app`, so it tests the same grants and limits the Worker runs under (a CI-only role would test a copy of the grants, and the migrations grant to `stockroom_app` by name). I hadn't kept that password, so I reset it on step-18-staging and, in the same sitting, gave the new one to both staging Hyperdrive configs with `npm run hyperdrive:create -- <file> --edit <id>` (same IDs, so nothing else changed) and to GitHub's `STAGING_TEST_CONNECTOR_URL`. Both configs then showed a new change time (main 16:20, enterprise 16:23 UTC). The first try missed the main config: always check `cf hyperdrive list` after an edit. If the password is lost again, repeat the reset; nobody needs to keep it.

### Evals in CI

The release is gated by `npm run evals -- --check`, which proves offline that the 30 eval prompts still fit the tools. Step 18's README asks for the step 17 eval script to run against staging through the Claude API, blocking the release if the pass rate drops. That needs an Anthropic API key, and Stockroom doesn't have one, so there is no pass-rate gate yet. When there is a key (scoped to an eval workspace, stored as a CI secret), add a job after `smoke-staging` that runs `npm run evals` against staging, and make `deploy-production` need it.

## Setup log

### Staging (done so far)

1. Neon branch `step-18-staging` in learn-mcp-2 (from its root branch), owner string in `.env` as `STAGING_DATABASE_URL`, IDs pinned with `npm run neon:ids -- --target staging`.
2. D1 `learn-mcp-step-18-staging-auth` (APAC), pinned, `npm run auth:migrate:staging`.
3. `npm run db:tenant-dbs:create:staging`, `npm run db:migrate:all:staging` (16 migrations on both databases; the tenants check found 0 dedicated companies), `npm run db:connector:prime:staging`, then I reset the `stockroom_app` password in the Neon console.
4. Hyperdrive `learn-mcp-step-18-staging-db` and `learn-mcp-step-18-staging-enterprise-db`, caching off, created by me with `npm run hyperdrive:create`, IDs pinned, the password removed from both request files afterwards.
5. KV `learn-mcp-step-18-staging-settings`, pinned. `npm run build:staging` passes.
6. Queues: `learn-mcp-step-18-staging-order-imports-dlq`, `-sales-events-dlq`, `-order-imports`, `-sales-events`.
7. First deploy with its secrets: `npm run secrets:staging` (run by me). Its own check passed: both secrets listed, `/mcp` answered 401.

### Staging on the account (checked 2026-12-17, read-only)

Live at https://learn-mcp-step-18-staging.mohsinrazaai90.workers.dev/mcp

| Check | Result |
|---|---|
| Worker | `learn-mcp-step-18-staging` exists |
| Secrets (names only) | `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY` |
| Workflow | `learn-mcp-step-18-staging-sales-report`, class `SalesReportWorkflow`, belongs to `learn-mcp-step-18-staging` (created by the deploy) |
| `order-imports` | consumer `learn-mcp-step-18-staging`: batch 5, 3 retries, max 2 at once, dead letters to `-order-imports-dlq`; producer the same Worker |
| `order-imports-dlq` | consumer `learn-mcp-step-18-staging`: batch 10, 3 retries |
| `sales-events` | consumer `learn-mcp-step-18-staging`: batch 10, 4 retries, max 2 at once, dead letters to `-sales-events-dlq`; producer the same Worker |
| `sales-events-dlq` | consumer `learn-mcp-step-18-staging`: batch 10, 3 retries |
| `POST /mcp` without sign-in | 401, with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| OAuth metadata | `resource` and `authorization_servers` both name the staging address |
| Hourly cron | none in the built config. cf has no command to list a Worker's schedules, so check the dashboard's Triggers tab to confirm it on the account. |

Every name above is staging's own: nothing is shared with steps 14 to 17 or with production.

### Production (in progress)

Done on 2026-12-17: D1 `learn-mcp-step-18-auth` (`dfa2bccc-3dc8-49c9-9165-778918a686df`, APAC) pinned and migrated; `stockroom_enterprise` created; 16 migrations on both databases (tenants check: 0 companies); `stockroom_app` primed; KV `learn-mcp-step-18-settings` (`ce1acf53abcc48a5ae2d47a719c493b8`) pinned; the four queues created, dead-letter queues first; `hyperdrive-production-main.json` and `-enterprise.json` written with the placeholder. Then I reset `stockroom_app`'s password on step-18-production and created Hyperdrive `learn-mcp-step-18-db` (`75957a29…`) and `learn-mcp-step-18-enterprise-db` (`78afb773…`), caching off, with the placeholder back in both files afterwards (count-checked). IDs pinned: 8 of 10 Hyperdrive configs. `npm run build:production` passes, and its output names only production's resources and has the hourly cron. Then I ran `npm run secrets:production` (the first deploy). Its own check passed: both secrets listed, `/mcp` answered 401. That finishes steps 1 to 10 below; the check in step 11 is the next section.

The full order:

Already done: the Neon branch `step-18-production` exists, its owner string is in `.env` as `PRODUCTION_DATABASE_URL`, and its project and branch IDs are pinned.

1. **D1** `learn-mcp-step-18-auth` in APAC (6 of 10), and pin its ID in `environments.ts` (`production.authDb.id`). Claude creates it after my OK.
2. `npm run auth:migrate:production`: the two D1 migrations. It must come before step 4, because `migrate:all` checks the tenants table in this D1.
3. `npm run db:tenant-dbs:create:production`: creates `stockroom_enterprise`.
4. `npm run db:migrate:all:production`: 16 migrations on both databases, then the tenants check (expect 0 companies).
5. `npm run db:connector:prime:production`, then **I** reset `stockroom_app`'s password in the Neon console: project learn-mcp-2, branch **step-18-production** (not the root branch "production"), Roles. I keep the password only in my password manager.
6. **Hyperdrive**: Claude writes `hyperdrive-production-main.json` and `hyperdrive-production-enterprise.json` with `PASTE-PASSWORD-HERE`. I paste the password, run `npm run hyperdrive:create -- <file> --dry-run`, then without `--dry-run`, put the placeholder back in both files, and give Claude only the two IDs. Claude count-checks the files and pins the IDs (8 of 10 configs).
7. **KV** `learn-mcp-step-18-settings`, and pin its ID. Claude creates it after my OK.
8. **Queues**, dead-letter queues first: `learn-mcp-step-18-order-imports-dlq`, `learn-mcp-step-18-sales-events-dlq`, `learn-mcp-step-18-order-imports`, `learn-mcp-step-18-sales-events`. Claude creates them after my OK.
9. Claude runs `npm run build:production` (build only) and checks the output names only production's resources and has the hourly cron.
10. **I** run `npm run secrets:production -- --dry-run`, then `npm run secrets:production` (the first deploy, with new secrets unlike staging's). It must end with both secrets listed and `/mcp` answering 401.
11. Claude checks production on the account the same way as staging above, and records it here.

### Production on the account (checked 2026-12-17, read-only)

Live at https://learn-mcp-step-18.mohsinrazaai90.workers.dev/mcp

| Check | Result |
|---|---|
| Worker | `learn-mcp-step-18` exists |
| Active version | `6aa85473-3297-405e-88a9-1af2e0604a57`, 100% of traffic, deployed with cf on 2026-12-17 |
| Secrets (names only) | `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY` (values unlike staging's) |
| Workflow | `learn-mcp-step-18-sales-report`, class `SalesReportWorkflow`, belongs to `learn-mcp-step-18` (created by the deploy) |
| `order-imports` | consumer `learn-mcp-step-18`: batch 5, 3 retries, max 2 at once, dead letters to `-order-imports-dlq`; producer the same Worker |
| `order-imports-dlq` | consumer `learn-mcp-step-18`: batch 10, 3 retries |
| `sales-events` | consumer `learn-mcp-step-18`: batch 10, 4 retries, max 2 at once, dead letters to `-sales-events-dlq`; producer the same Worker |
| `sales-events-dlq` | consumer `learn-mcp-step-18`: batch 10, 3 retries |
| `POST /mcp` without sign-in | 401, with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| OAuth metadata | `resource` and `authorization_servers` both name the production address |
| Hourly cron | `17 * * * *` in the built config (cf can't list a Worker's schedules; the dashboard's Triggers tab shows it) |

Staging and production each have their own Worker, D1, KV, two Hyperdrive configs, four queues, Workflow, rate-limit namespaces and secrets. Nothing is shared between them or with steps 14 to 17.

### Free-plan counts on the second Cloudflare account

| Resource | Before step 18 | After staging | After production | Limit |
|---|---|---|---|---|
| D1 databases | 4 | 5 | 6 | 10 |
| Hyperdrive configs | 4 | 6 | 8 | 10 |
| Cron triggers | 3 | 3 | 4 | 5 (to confirm in Cloudflare's limits page) |

Steps 19 and 20 will need Hyperdrive configs of their own, which goes past 10: plan for it before then.
