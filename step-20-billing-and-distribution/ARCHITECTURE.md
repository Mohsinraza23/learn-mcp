# Architecture: the boundaries of this server

Coding agents write most of the changes here, and nobody reads every line. These five rules are the part that must not drift, so a script checks them on every push:

```powershell
& "C:\Program Files\Git\bin\bash.exe" scripts/check-architecture.sh
```

(In Git Bash, on a Mac or on Linux: `bash scripts/check-architecture.sh`.)

I decide the rules. An agent may propose a change to one, but **never in the same commit as the code it governs**, or the rule would simply move out of the way of the change it should have stopped.

## The rules

| # | Rule | Where it is allowed | Why |
| --- | --- | --- | --- |
| 1 | Only one module opens a database transaction or sets the company for it (`set_config`) | `src/db.ts` | Row-level security shows the rows of the company that was set. One place that always sets it first is one place to get right. |
| 2 | Tools, resources and widgets never import the database driver. No other file in `src/` does either | `src/db.ts` | A tool with its own connection could skip the company, the time limits and the router that picks the right database. |
| 3 | KV keys and Durable Object names are built only by the tenant helpers | `tenantKey` and `tenantObjectName` in `src/tenant.ts`, for a user or for the whole company | A key without the company in it is shared by every company. |
| 4 | No tool's input has a company or user ID | Nowhere | The company and user come from the verified token. If Claude could send them, anyone could ask for someone else's data. |
| 5 | Only the env module reads secrets | `src/env.ts` | Each secret has one reader and one user, so it is easy to see who can leak it. |

Every secret is listed in `.dev.vars.example` with a `replace-with` value. The check reads the names from there, so rule 5 covers a new secret as soon as it is listed.

## How a call reaches the data

```text
src/index.ts        checks the token, then asks src/tenant.ts who is calling
src/tenant.ts       company, user and role, from the token and D1
src/errors.ts       counts the call against the company's plan, or stops it here
a tool              gets the tenant context and the router, nothing else
src/tenant-router.ts  picks the company's database: shared or its own
src/db.ts           opens the transaction, sets the company, runs the query
```

The queue consumers, the hourly sweep and the Workflow start in their own way, but use the same router and the same `src/db.ts`.

Stripe's webhook has no signed-in user. It checks the signature, asks one database function which company the payment page was made for, and from there goes through the same router and `src/db.ts` as everything else.

## Decisions

- **The plan check sits in `recoverable()` (step 20),** which every tool already goes through, so no tool can forget it. `src/billing/gate.ts` decides; the tools only ask it for larger amounts.
- **The plan is in Neon and the counts are in a Durable Object.** The plan is a business record that only Stripe's webhook changes. A count needs "is there room?" and "take it" to be one step, which the object gives and a database row under load would make slow.
- **`scripts/check-architecture.sh` was widened for step 20:** rule 3 now also accepts `tenantObjectName(x, "company")`, the helper's existing company-wide form. That change goes in its own commit, before the billing code.

- **Rule 1 names `src/db.ts`, not the tenant module.** The first idea was the tenant module. The code already did this work in `src/db.ts` alone, next to the driver it needs, so the rule was changed to say so. `src/tenant.ts` says *who* is calling and never touches Postgres.
- **`src/env.ts` was added for rule 5.** Before, `src/index.ts` read both secrets itself. Here the code changed and the rule stayed.
- **A Hyperdrive address isn't covered by rule 5.** It lasts a short time, only works inside this Worker, and Neon's password is not in it. `src/index.ts` and `src/reports/workflow.ts` read it to build the router.
- **`scripts/` and `test/` are outside the rules.** They run on my computer as the database's owner, to migrate, seed and check, and are never part of the Worker.

## What the check can't see

It searches text; it doesn't understand the code. Its first comment lists what gets past it. These tests cover the most important gaps by looking at what the server really does:

- Rule 4: `test/tenant.test.ts` reads every tool's input over MCP, at any depth.
- Rules 1 to 3: `test/tenancy/` signs in as two companies and tries to read and change each other's data.
