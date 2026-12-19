# Release checklist: learn-mcp-step-18

How a change reaches production, and how to undo it. Run the commands in this step's folder.

**Not practised yet:** the rollback and gradual commands below passed a dry run (2026-12-19). Neither has been run for real.

## 1. Before the release

- [ ] The version is raised in `package.json` and `src/server.ts` (both, and the same):
  - **patch**: a fix that changes no tool.
  - **minor**: a new tool, or a new optional input or output field.
  - **major**: a tool, or a field clients use, is renamed, removed or changes meaning. Add the new one first and keep the old one for a while, because saved prompts depend on it.
- [ ] One line is added to the changelog below.
- [ ] If `evals/tools.json` changed, I read its diff: it is what the model sees.
- [ ] New migrations only add (no dropped or renamed columns), so the previous version still works on the new tables. I run them by hand on staging, then on production, before approving. CI never does.

## 2. Release

- [ ] Push to `main`. CI runs the checks, builds once, deploys staging, smoke-tests it and runs the cross-tenant suite there.
- [ ] Write down the version live in production now: it is the rollback target.

  ```powershell
  npx cf workers deployments list --worker learn-mcp-step-18
  ```

- [ ] Approve `deploy-production` in GitHub's Actions tab only if every job before it is green.

**Gradual rollout: not set up yet.** CI sends 100% of traffic to the new version at once, which is acceptable while production holds only test companies. Before real customers, change the production job to upload without deploying (`cf workers versions create --prebuilt`), then split the traffic by hand: 10%, wait an hour, 50%, then 100%. Two versions share one database during that time, which is the other reason migrations only add.

```powershell
node node_modules/cf/bin/cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{\"version_id\":\"NEW-VERSION-ID\",\"percentage\":10},{\"version_id\":\"OLD-VERSION-ID\",\"percentage\":90}]'
```

## 3. Roll back

Roll back first and look for the cause afterwards. At once if: a company sees another's data, `/mcp` or sign-in answers 500, the smoke test fails, or a client can no longer connect.

```powershell
node node_modules/cf/bin/cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{\"version_id\":\"OLD-VERSION-ID\",\"percentage\":100}]'
```

Add `--dry-run` to see the request without sending it. The `\"` is needed because Windows PowerShell 5.1 strips plain quotes, and `node …/cf` instead of `npx cf` avoids cmd.exe. In the dashboard: **Workers & Pages**, the Worker, **Deployments**, the three dots beside the version, **Rollback**.

Then run `npm run smoke:production`, and revert the commit, or the next push ships the same fault again.

**A rollback changes the code only.** It doesn't undo Neon or D1 migrations, data, secrets or other resources. Cloudflare refuses it if a Durable Object class was added, renamed or deleted in between, or a queue or KV namespace it needs is gone.

## 4. Watch after the release

For the first 30 minutes, and again the next day. `OBSERVABILITY.md` explains each line.

```powershell
npx cf observability tail --worker learn-mcp-step-18
```

- [ ] `npm run smoke:production` passes.
- [ ] Claude, and ChatGPT once it works, can still connect **and call a tool**. A 200 on `tools/list` is not enough: ChatGPT got one and still gave up.
- [ ] `tool_call` lines: no rise in `failed` (our fault) or `rejected` (the model can't fit the schema).
- [ ] No `audit_failed`, `Resolving the tenant failed` or Postgres connection errors.
- [ ] No `import_dead_letter`, and no `event_message` with `gave_up`.
- [ ] Traces: no 500s on `/mcp` or `/api/auth/`, and no tool much slower than before.

## Changelog

| Date (UTC) | Commit | Production version ID | Change |
|---|---|---|---|
| 2026-12-19 13:14 | `2cf2086` | `09a5d7f8-f2aa-4afa-a566-bc2c2b1b0b1b` | Tool input patterns that clients written in Python can read (no `\p{Cc}`) |
| 2026-12-18 19:07 | `3bac1a6` | `751b863b-2037-4726-b681-c84cbede4fd2` | First release through CI |

Both went out as version 1.0.0. Raising the number starts with the next release.
