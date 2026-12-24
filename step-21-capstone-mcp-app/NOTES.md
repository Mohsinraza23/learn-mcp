# Step 21 notes: Stockroom Inventory

Live `/mcp` URL: `https://learn-mcp-step-21.mohsinrazaai90.workers.dev/mcp` (production). Staging: `https://learn-mcp-step-21-staging.mohsinrazaai90.workers.dev/mcp`.

Stockroom Inventory is Stockroom's second product: an AI-native inventory and purchasing app for the same small distributors and retailers. Staff and managers run the stockroom by asking Claude or ChatGPT, and the right screen (stock table, reorder form, purchase-order card, KPI dashboard) appears in the chat.

## Log

- 2026-12-21: step 20's source and config copied into this folder (no README, NOTES, build folders, `.env*` or `.dev.vars*`), Worker renamed to `learn-mcp-step-21`, `npm install` and `npm run typecheck` pass.
- 2026-12-21: design below written (instruction 2).
- 2026-12-21: clean base (instruction 3, section 10). `npm run typecheck` and the architecture check pass. Worker tests not run: this folder has no `.env` yet. No cloud resources created.
- 2026-12-21: two Neon branches agreed (staging, production) with dev on step-08-dev; no D1 or Hyperdrive deleted (none of the earlier steps is graded yet, so 10/10 is fine).
- 2026-12-21: D1 `learn-mcp-step-21-staging-auth` (`da1dcc97-96f9-4da6-9587-6949f45ad032`) and `learn-mcp-step-21-auth` (`5ebd14f0-9248-48d0-8970-b8127ffea90b`) created in the second account (D1 now 10/10), pinned in `environments.ts`, and both D1 migrations applied to each (tables `user`, `member`, `organization`, `tenants` checked).
- 2026-12-21: Neon branches `step-21-staging` (`br-restless-brook-bic9swi8`) and `step-21-production` (`br-blue-boat-bih1nnhc`) in learn-mcp-2 (`bold-wave-94186334`) pinned in `environments.ts`. Migrations 0001 and 0002 applied to `inventory_dev` (step-08-dev) and to `inventory` on both new branches. `stockroom_app` given a throwaway password on both new branches, to be replaced by a console reset.
- 2026-12-21: the step-08-dev `stockroom_app` connection string was pasted into the chat by mistake, so that password counts as exposed: reset it in the Neon console and update every `.env` that uses it.
- 2026-12-21: Hyperdrive configs `learn-mcp-step-21-staging-db` (`1bb2ca07bf35405bb6080f7885276c7e`) and `learn-mcp-step-21-db` (`925476bfc17f4343a95358b6ac9e6adb`) created by hand with `npm run hyperdrive:create` (Hyperdrive now 10/10), pinned in `environments.ts`, and read back: direct host of each branch, port 5432, database `inventory`, role `stockroom_app`, caching off.
- 2026-12-21: instructions 4 to 6 built (section 11): migration `0003_inventory.sql` (applied to `inventory_dev` only; staging and production get it before their first deploy), 19 inventory tools, the four screens, the PO draft in the `UserState` Durable Object and the `PurchaseApprovalWorkflow`. New tests: inventory, approval, cross-tenant and the widget screens.
- 2026-12-21: full Worker suite 110/110 (11 files), widget tests 12/12, typecheck 0 errors, architecture check 5 rules, 0 broken.
- 2026-12-21: instruction 7 started. Migration 0003 applied to `step-21-staging` and `step-21-production`. `test/injection.test.ts` rebuilt on supplier names and order notes (4/4). `SECURITY.md` written (13 risks, each with its test). `.github/workflows/step-21-ci.yml` written (section 12); staging and production built locally from one commit hold the same bundle. `scripts/smoke.ts` no longer checks step 20's plans page and Stripe webhook. 25 eval prompts in `evals/prompts.md`.
- 2026-12-21: first deploys done by hand with `npm run secrets:staging` and `npm run secrets:production`. GitHub environments `step-21-staging` and `step-21-production` (required reviewer), repository secret `STEP21_CLOUDFLARE_API_TOKEN` and the two staging test secrets set. `npm run smoke:staging` and `npm run smoke:production` both pass: `/mcp` answers 401 without a token and the metadata names each Worker's own origin.
- 2026-12-21: `scripts/seed-sample.ts` written (section 13) and tested on dev: dry run changes nothing, the first run added 3 suppliers, 10 products and 20 movements, a second run added nothing. Test companies `sample-check-harbor` and `sample-check-cedar` stay in `inventory_dev`. A first try reached `neondb` instead of `inventory_dev` and failed inside its transaction, so nothing changed there; the script now picks the environment's own database like `migrate.ts`.
- 2026-12-21: production seeded, dry run first. Company A (`uRxhGkwAOWAUzjNR4SnP0xtjoH5THgK8`, signed up in claude.ai with my main email) has **harbor**: USD, 10 products, 5 low, `ENV-DL` out of stock. Company B (`NBy8HXDdkellxkWa8W9KGUpP0AjSS1ne`, signed up in ChatGPT with my second email) has **cedar**: PKR, 10 products, 4 low, `SUGAR-1KG` out of stock. Read back from `stock_levels`: only these two companies hold stock on production. Both are still named "Mohsin Raza's company" in D1.
- 2026-12-22: first CI release, [run #1](https://github.com/Mohsinraza23/learn-mcp/actions/runs/51061991323) on commit `1512505`: all six jobs passed and production was deployed after my approval.
- 2026-12-22: client interview, demo and five acceptance tests (CLIENT.md): 3 passed, 2 failed (section 9, `verification/oracle.md`).
- 2026-12-21: `stockroom_app` passwords reset in the Neon console on `step-21-staging` and `step-21-production`. **Still to do:** the dev reset on `step-08-dev` (the exposed password), then update `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` here and in every earlier step's `.env` that uses it.

## 1. The client's need, in one paragraph

Stockroom's customers keep stock in spreadsheets. They run out of fast sellers, over-order slow ones, and purchase orders get stuck waiting for a manager who is on the shop floor. They want: see what is low, build a purchase order in a few messages, have a manager approve it without chasing, and know when the delivery is late. Every company's staff, stock and suppliers must stay apart.

## 2. Tenants and roles

- **Tenant = company** = a Better Auth organization in D1, chosen when the user connects and carried in the token (step 4 and step 7, unchanged). Membership and role are re-read from D1 on every request. No tool takes a company or user ID.
- **Roles, as the product shows them:** **staff** and **manager**. They are stored as Better Auth's own roles, so sign-in, invitations and the consent page stay exactly as approved in step 4:

| Stored role (D1) | Product role | May |
| --- | --- | --- |
| `member` | staff | see stock, suppliers, POs and KPIs; record receipts and stock counts; build and submit a PO draft; confirm a delivery |
| `admin`, `owner` | manager | everything staff may, plus approve or reject a PO, cancel a PO, add and edit products and suppliers, write-offs, company settings, members, audit log |

- A manager's right is re-checked **at the moment it is used**, also inside the approval Workflow (a manager demoted while a PO waits can no longer approve it).
- **Tier:** shared tables with forced row-level security only. No enterprise tier (section 6).

## 3. Business data in Neon (3NF)

A fresh schema, not the sales tables. Every table has `org_id`, every key starts with it, row-level security is forced with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, and the company is set per transaction in `src/db.ts` only.

| Table | Key | Columns | Why it is its own table |
| --- | --- | --- | --- |
| `suppliers` | `(org_id, supplier_id)` | name (unique per company), email, phone, lead_time_days, payment_terms, notes | supplier facts depend only on the supplier |
| `products` | `(org_id, product_id)` | sku (unique per company), name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id → suppliers, active | product facts depend only on the product; the supplier's details are not repeated here |
| `stock_movements` | `(org_id, movement_id)` | product_id → products, quantity_change (≠ 0), kind (`receive`, `sale`, `adjust`, `count`, `write_off`), reason, po_id → purchase_orders (null if none), created_by, created_at, request_ref (unique per company, makes retries safe) | append-only history; **stock on hand is derived** (`SUM(quantity_change)`), never stored, so it can't disagree with its history |
| `purchase_orders` | `(org_id, po_id)` | po_number (unique per company), supplier_id → suppliers, status (`pending_approval`, `approved`, `rejected`, `sent`, `received`, `cancelled`), created_by, submitted_at, decided_by, decided_at, expected_on, received_at, note | order header facts depend only on the order |
| `purchase_order_lines` | `(org_id, po_id, line_no)` | product_id → products, quantity, unit_cost | a line depends on the whole key; `unit_cost` is the price **agreed on that order**, a fact of the order, not a copy of the product's current cost (same reasoning as step 5's sale price) |
| `po_reminders` | `(org_id, reminder_id)` | po_id, kind (`approval_overdue`, `delivery_overdue`), created_at, resolved_at | reminders the approval Workflow writes, shown to managers |
| `company_settings` | `org_id` | currency, approval_reminder_hours, delivery_grace_days | one row per company |
| `po_counters` | `org_id` | last_number | each company numbers its own orders (PO-00001 onwards); one row, locked while a number is taken |
| `audit_log` | `(org_id, entry_id)` | kept from step 16 | who did what, no free text |

Plus a view `stock_levels` (on hand per product, joined to reorder point) for the reads. The Worker connects as a least-privilege role per environment (no `BYPASSRLS`), with `SELECT` everywhere it reads and only the `INSERT`/`UPDATE` each tool needs; nothing gets `DELETE` (cancelling is a status, history is append-only).

## 4. Tools

Every tool: a Zod 4 input and output schema in `z.object(...)`, structured content plus a one-line text summary, recoverable errors, one OAuth scope (`stockroom:read`, `stockroom:write`, `stockroom:admin`) and the role check inside.

| Tool | Who | Annotations | Screen | What it does |
| --- | --- | --- | --- | --- |
| `list_stock` | staff | readOnly, idempotent | **stock table** | stock on hand per product, filter by text, supplier or `low_only`, paginated |
| `get_product` | staff | readOnly, idempotent | – | one product by SKU, with its last 10 movements |
| `list_suppliers` | staff | readOnly, idempotent | – | suppliers with lead times and terms |
| `get_inventory_kpis` | staff | readOnly, idempotent | **KPI dashboard** | stock value, items below reorder point, stock-outs, open PO value, POs waiting for approval and their age, late deliveries |
| `open_reorder_form` | staff | readOnly, idempotent | **reorder form** | opens the form prefilled with low-stock items and their preferred suppliers; the form calls the draft tools |
| `list_purchase_orders` | staff | readOnly, idempotent | – | POs by status, paginated |
| `get_purchase_order` | staff | readOnly, idempotent | **PO card** | one PO with lines, total, approval and delivery status, reminders |
| `record_stock_movement` | staff (`write_off` manager) | not readOnly, not destructive, idempotent by `request_ref` | – | receipt, sale, count or adjustment; a write-off asks for confirmation |
| `add_to_po_draft` | staff | not readOnly, idempotent | PO card | adds or changes lines in the caller's draft (Durable Object) |
| `view_po_draft` | staff | readOnly, idempotent | PO card | the caller's current draft |
| `clear_po_draft` | staff | destructive | – | empties the draft, after a confirmation |
| `submit_po_draft` | staff | not readOnly, not destructive | PO card | saves the draft as a PO `pending_approval` and starts the approval Workflow |
| `decide_purchase_order` | manager | destructive (commits money), confirmation | PO card | approve or reject a PO waiting for approval |
| `confirm_delivery` | staff | not readOnly, idempotent per PO | PO card | records the receipt movements and tells the Workflow the delivery came |
| `cancel_purchase_order` | manager | destructive, confirmation | PO card | cancels a PO that hasn't been received |
| `upsert_product` | manager | not readOnly, idempotent by SKU | – | add or edit a product |
| `upsert_supplier` | manager | not readOnly, idempotent by name | – | add or edit a supplier |
| company tools (kept from step 16) | mixed | as before | – | `list_my_companies`, `get_company_settings`, `update_company_settings`, `list_company_members`, `invite_member`, `remove_member`, `list_audit_log` |

Confirmations use step 16's stateless `input_required` elicitation (sealed `requestState` bound to company, user, tool, arguments and expiry) with the two-call fallback for clients without elicitation.

## 5. Screens (MCP Apps widgets, React)

Built on the step 19 widget library (`DataTable`, `Form`, `KpiCard`, `Meter`, `Panel`), self-contained `ui://` resources, host theming, small payloads.

| Widget | Opened by | Shows | Picked when the user… |
| --- | --- | --- | --- |
| `stock-table` | `list_stock` | SKU, name, on hand, reorder point, a meter, supplier | wants to see or check stock |
| `reorder-form` | `open_reorder_form` | low items with suggested quantities, editable, "add to draft" and "submit" | wants to reorder or restock |
| `po-card` | `get_purchase_order`, draft tools, `submit_po_draft`, `decide_purchase_order`, `confirm_delivery` | header, lines, total, a status timeline (submitted → approved → sent → received), reminders | asks about one order or its approval |
| `kpi-dashboard` | `get_inventory_kpis` | four to six key figures and the low-stock list | asks how the stockroom is doing |

Every tool also returns its text summary, so a client that draws no widget still gets the answer.

## 6. Extras

### Chosen

**1. Durable Objects: the purchase-order draft (and per-user write limits).**
- *Need:* staff build a PO over several messages ("add 20 boxes of A4", "make the pens 50", "add stapler from the same supplier") and switch between Claude and the reorder form. No line may be lost or duplicated between messages.
- *Why simpler isn't enough:* the MCP handler is stateless and memory between requests is forbidden. KV can be a minute stale, so two quick messages could overwrite each other. A Neon draft table would work but puts scratch state that changes every message into the business database and its audit, and still needs a separate counter for write limits. One SQLite Durable Object per user (`org:<orgId>:user:<userId>`, from the verified token only) is strongly consistent and holds both.
- *Running cost:* free plan covers it (100,000 requests a day, SQLite storage). On Workers Paid it is inside the included 1 million requests a month at this scale: about $0 extra.

**2. Workflows: manager approval with waiting and reminders.**
- *Need:* a PO waits for a manager who may not answer for a day, then waits days for the supplier's delivery. Managers forget; deliveries come late.
- *Why simpler isn't enough:* a tool call can't wait for days. A cron job would need a trigger the account doesn't have (5 of 5 used) and would poll Neon every hour. A Queue gives no ordered steps or waits. A Workflow run per PO does: `step.waitForEvent("decision")` with a timeout, a reminder written every `approval_reminder_hours` until a manager decides, a re-check of that manager's **current** role before the order is marked approved and sent, then `step.waitForEvent("delivery")` until `expected_on` plus `delivery_grace_days`, writing a `delivery_overdue` reminder each day after. Every run carries the tenant envelope (`orgId`, `userId`, `requestId`).
- *How reminders reach people:* as `po_reminders` rows, shown in `get_inventory_kpis`, `list_purchase_orders` and the PO card the next time a manager asks. No email provider yet (section 9).
- *Running cost:* free plan covers it (Workflows are billed as Workers requests and CPU; a sleeping step costs nothing). About $0 extra at pilot scale.
- *Fallback:* nothing client-side depends on it; status is read through `get_purchase_order`.

### Left out (one line each)

- **Reference data and starter prompts:** the catalog and supplier terms are reached through tools, and prompts are rarely used by clients.
- **Company SSO:** Stockroom's small customers sign in with email and password; none asked for SSO.
- **Enterprise tier:** no customer needs a dedicated database, and it would cost a Hyperdrive config the account doesn't have.
- **Search by meaning:** the product doesn't answer from documents; products are found by SKU or name.
- **Workers KV:** company settings are one small row read in the same transaction; no cache needed.
- **Skills over MCP:** the reorder review is one guided flow (`get_inventory_kpis` → `open_reorder_form`) that tool descriptions already explain.
- **Queues:** no bulk CSV import in the pilot; add when a customer sends supplier price lists.
- **Tasks:** no long-running report; every read is one fast query.
- **Events:** clients see low stock and reminders when they ask, and Events support is still rolling out.
- **Self-serve billing:** the pilot companies are invoiced monthly; Stripe comes back when self-serve sign-up opens.
- **Directory listing:** pilot companies connect by URL; listing comes after the pilot.

## 7. Environments, CI and resources

Second Cloudflare account (`3f9792725e3d023fc40a7d7e94cc3f5b`): D1 **10/10**, Hyperdrive **10/10**, cron **5/5** after this step (8/10, 8/10 and 5/5 before it).

| | dev | staging | production |
| --- | --- | --- | --- |
| Worker | none (local only) | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| D1 sign-in | local copy | `learn-mcp-step-21-staging-auth` (**9/10**) | `learn-mcp-step-21-auth` (**10/10**) |
| Neon branch | `step-08-dev` (existing, first project) | `step-21-staging` (new, `learn-mcp-2`) | `step-21-production` (new, `learn-mcp-2`) |
| Neon database | `inventory_dev`, plus the tests' throwaway databases | `inventory` | `inventory` |
| Connector role | `stockroom_app` (branch-wide, own password per branch) | same name, its own password | same name, its own password |
| Hyperdrive (caching off) | none (local connection) | `learn-mcp-step-21-staging-db` (**9/10**) | `learn-mcp-step-21-db` (**10/10**) |
| Durable Object `UserState` and Workflow `PurchaseApprovalWorkflow` | local | created on deploy | created on deploy |
| Cron, KV, Queues | none | none | none (cron stays 5/5) |
| Secrets | `.dev.vars` | `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY` | different values of the same two |

- **Changed from the first draft (one branch, three databases):** the step 18 scripts refuse two owner strings that reach the same Neon branch (`scripts/env.ts`, `scripts/neon-branch.ts`), because one branch means one owner password: a staging migration string could then change production. So each environment gets its own branch. That is **two** new branches in `learn-mcp-2`, not one, and dev reuses `step-08-dev`, so no third. Each new branch keeps the parent's tables, so the product's data goes in a fresh, empty `inventory` database on it; nothing copied from the parent is read.
- **Headroom is zero** after this: D1 and Hyperdrive both reach 10/10. Decided: nothing is deleted, because no earlier step is graded yet. A resource made by mistake can't be redone until one is freed.
- **CI** (`.github/workflows/step-21-ci.yml`, written in instruction 7, modelled on step 18): every push runs the architecture check, typecheck, widget tests and all tests on a throwaway Postgres service. On `main`, it builds staging and production from the same commit and proves the bundles match, deploys staging, smoke-tests it and runs the cross-tenant suite against staging, then waits for your approval in a GitHub environment before deploying production. CI never runs migrations or changes secrets. GitHub needs `STEP21_CLOUDFLARE_API_TOKEN` for account 2 only, and the staging owner and connector strings for the tenancy job (section 12); nothing from production goes to GitHub.

## 8. Price

**What it costs to run.** Every company shares one Worker, one Neon compute and one D1, so the bill has a floor, not a price per company. Figures are the ones I checked for step 20; check Cloudflare's and Neon's pricing pages again before quoting a client.

| Item | Free plans (today) | Paid, for real customers |
| --- | --- | --- |
| Cloudflare Workers Paid (Workers, Durable Objects, Workflows, D1, Hyperdrive) | $0 | $5 a month, with generous included usage |
| Neon Launch: 0.25 compute awake all month, about 182 hours at $0.106 | $0 | about $19 a month (less when it scales to zero at night) |
| Storage: a company's stock history is a few MB a year | $0 | well under $1 a month for the first customers |
| **Total** | **$0** | **about $25 a month**, the same for 1 company or 20 |

**What one company costs on top:** almost nothing per call. A stockroom makes a few hundred tool calls a day at most, each a short Neon transaction. The approval Workflow sleeps between steps, and sleeping costs nothing. The rate limits (120 requests and 20 writes a minute per user) cap what one company can use.

**Suggested price** (my reasoning; the client conversation in CLIENT.md decides):

| Plan | Price a month | For |
| --- | --- | --- |
| Starter | **$39 per company** | up to 5 people, all features |
| Team | **$79 per company** | up to 20 people, help setting up suppliers and products |
| Setup | **$150 once** | loading their product list and opening stock, a 30-minute training call |

- **Covers costs:** the first Starter customer pays the whole ~$25 floor; every customer after that is mostly margin.
- **Value, not cost, sets it:** one avoided stock-out of a fast seller, or one purchase order that isn't stuck for a week waiting for a manager, is worth more than a month's fee to a small distributor. The price is below a part-time clerk's day.
- **Not per call:** small shops want a fixed bill. Usage limits stay as a protection (step 20's pattern), not as the price.
- **Client feedback (2026-12-22, a family member playing a general-store owner):** "Rs 500 to 1,000 a month" if they can ask on a phone what is running low and get a supplier list. After trying it: "I'll pay Rs 500 a month. But first let me use it free for a few days."
  - That is a small fraction of the $39 Starter price, so **$39 doesn't fit a shop this size**; it still has to be tested on a larger distributor.
  - Rs 500 to 1,000 doesn't cover the ~$25 floor from one shop. It works only with many small shops sharing the floor, or while the free plans are enough.
  - They want a **free trial first**. Its length, and whether to add a small-shop plan in rupees, are still to decide.
- Billing isn't built in this product (left out in section 6): invoices are sent by hand for the first customers.

## 9. Known limits

- Reminders are shown in the app, not emailed (no email provider chosen yet).
- One stock location per company.
- Deliveries are all or nothing: `confirm_delivery` receives a whole order. A short delivery is recorded with `record_stock_movement` and the order stays open for a manager to cancel.
- No approval threshold: every order waits for a manager, including small ones. (Designed in section 3 at first, left out to keep the approval path to one rule; add it with a `service:` approver when a customer asks.)
- A manager may approve an order they submitted themselves (small companies often have one manager). Separation of duties is a setting to add later.
- The server doesn't contact suppliers: "sent" means approved for ordering. The manager places the order and tells the supplier about a cancellation.
- Not yet rebuilt from step 20 (section 10): the confirm, observability and lifecycle suites. Injection was rebuilt in instruction 7 (`test/injection.test.ts`); cross-tenant, roles, two-users, user state and audit are covered by the suites in section 11.
- **No sales report** (client acceptance test 5, failed 2026-12-22: "How much oil and cooking ghee sold last week?"). Sales are recorded as stock movements with a date, but no tool adds them up by item and period. A read-only tool over `stock_movements` would answer it; not built yet. It would only count sales the shop records in the app.
- **Adding stock can fail in ChatGPT, and an unknown product can't receive stock** (client acceptance test 4, failed 2026-12-22: "Add 2 more cartons of Coca-Cola"). Two separate problems: ChatGPT didn't reach the tool (cause not found yet), and Coca-Cola isn't in the sample catalog, so it would have been refused anyway. Until fixed: a manager adds the product first (`upsert_product`), then the stock is recorded against its SKU (`record_stock_movement`).
- Company names come from sign-up ("<name>'s company") until the owner renames them; the two production test companies are still named that way.

**Fallbacks** (what still works when something doesn't):

| If | Then |
| --- | --- |
| The client shows no widgets (a host without MCP Apps) | Every tool also answers in text with the same figures; the screens are a convenience, never the only way |
| The client can't show a confirmation form (no elicitation) | The two-call fallback: the tool returns a summary and a `confirmation_token`, and the person says yes in the chat |
| A Workflow run fails or is lost | The order stays in Neon with its status; a manager can still approve, cancel or confirm delivery by tool, and `get_purchase_order` shows where it is |
| A manager is demoted while an order waits | The run re-checks the role before sending and puts the order back to waiting |
| Neon is slow or down | Tools answer with a clear "try again" error inside the deadline; nothing is half-written, because each tool is one transaction |
| The Durable Object (draft) is unavailable | Drafts can't be changed until it is back; stock, orders and approvals don't depend on it |

## 10. Clean base (instruction 3)

**Kept:** sign-in and consent (Better Auth, D1, organization plugin, CIMD), the tenant context and router (shared tier only), `src/db.ts` with row-level security per transaction, scopes, step 16's confirmations, audit log and rate limits, the `UserState` Durable Object (rate limit and used confirmations), the company tools (`list_my_companies`, `list_company_members`, `invite_member`, `remove_member`, `list_audit_log`), structured logs and traces, the widget build and widget library (`DataTable`, `BarChart`, `Form`, `KpiCard`, `Meter`, `Panel`), the migration runner, the architecture check, and the Vitest setup for the Workers runtime.

**Removed:** sales tools and schema, draft orders, CSV imports and Queues, sales reports (Workflow, Tasks), Events, policy search and embeddings, skills and playbooks, KV settings cache, Stripe billing and the usage object, the enterprise database, the hourly cron, the evals, and the sales widgets. Neon migrations start again at `0001_connector_role.sql` and `0002_audit_log.sql`.

**Tests removed with them, to rebuild on inventory data in instruction 4** (the originals are still in `step-20-billing-and-distribution/test/` to adapt): the cross-tenant suite, tenant, confirm, audit, injection, roles, secrets, tools, two-users, isolation gaps, entry points, observability, tenant router, lifecycle, user state. Kept: auth, CIMD, security, db, limits, migrator, scopes, company tools.

**Changed on purpose:** environments are dev, staging and production; scripts take `--target staging`; the consent page and invitation text speak of stock, purchase orders, staff and managers; settings tools come back on Neon in instruction 4.

## 11. What instructions 4 to 6 built

**Data model** (`db/migrations/0003_inventory.sql`): the tables of section 3, each with `org_id` first in every key, foreign keys that include `org_id` (a row can only point at its own company's rows), forced row-level security with `USING` and `WITH CHECK`, `UPDATE` granted only on the columns a tool changes, and no `DELETE` or `TRUNCATE` for anyone. Stock on hand is the `stock_levels` view, `security_invoker = true`, so it runs under the caller's row-level security and not as its owner.

**Tools** (`src/inventory/tools.ts`, SQL in `src/inventory/store.ts`, result schemas shared with the screens in `src/inventory/results.ts`): the 17 tools of section 4 plus `get_company_settings` and `update_company_settings`, back on Neon. Decisions made while building:
- `record_stock_movement` locks the product row before reading stock, so two sales of the last item can't both succeed and stock never goes below zero; `request_ref` makes a retry record once.
- Without a `supplier` argument, `add_to_po_draft` adds a product only to a draft for its own preferred supplier; naming the supplier overrides this.
- The draft keeps only SKUs, quantities and the supplier. Prices come from the catalog when it is submitted and are then fixed on the order lines.
- `submit_po_draft` saves the order with the draft's ID and version as `request_ref`, so a retried submit returns the same order.

**Extra 1, Durable Object** (`src/user-state.ts`): the draft lives in the caller's own `UserState` (`org:<orgId>:user:<userId>`), changed in one synchronous transaction per call, with a version that a submit and a clear check.

**Extra 2, Workflow** (`src/inventory/approval.ts`, binding `PO_APPROVAL`): one run per order. It waits for a decision with `approval_reminder_hours` reminders (at most 14, then the order expires), re-checks the approver's current role in D1 before the order is marked sent (if they were demoted or removed, the approval is undone and the order waits again), then waits for the delivery and raises a `delivery_overdue` reminder each day past the expected date plus `delivery_grace_days`. Reminders and expiry run as `service:approval-run`. An event only means "look again": the run reads the order from Neon each time.

**Screens** (`widgets/`): `stock-table` (with a level meter and Show more), `kpi-dashboard`, `reorder-form` (one supplier at a time, quantities start at the suggested reorder quantity, adds to the draft and submits it) and `po-card` (an order's progress from submitted to received in words, or the draft with a submit button). Each about 460 KB.

**Tests:**
- `test/inventory.test.ts`: stock, paging, stock never below zero, retries, counts, key figures, staff and manager roles, the draft, the reorder form, strict inputs.
- `test/approval.test.ts`: the Workflow end to end, reminders, reject, cancel, an approver demoted between approving and sending, a starter removed before the run starts, and late deliveries.
- `test/cross-tenant.test.ts`: company B can't read, change or confirm the existence of company A's stock, orders, drafts or audit rows through any tool. In Postgres, as `stockroom_app`: every table has row-level security forced, the view is `security_invoker`, a row for another company and a key into another company are refused, and nothing can be deleted.
- `widgets/test/inventory-widgets.test.tsx`: what each screen says, its buttons, and hostile names staying text.

## 12. Staging, production and CI (instruction 7)

| | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| D1 sign-in | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| Neon | `step-21-staging`, database `inventory` | `step-21-production`, database `inventory` |
| Hyperdrive | `learn-mcp-step-21-staging-db` | `learn-mcp-step-21-db` |
| Workflow | `learn-mcp-step-21-staging-po-approval` | `learn-mcp-step-21-po-approval` |
| Deployed by | CI after the checks | CI after the checks, staging smoke and staging tenancy, and **my approval** |

`.github/workflows/step-21-ci.yml` (at the repository root), as in step 18:
1. **checks** on every push: architecture check, typecheck, widget tests, then all Worker tests against a throwaway Postgres 17 in the job (non-superuser owner, so the REVOKEs are really tested).
2. **build** on `main`: one commit built in both modes; the job fails unless the two code bundles are identical, so production runs exactly what staging ran.
3. **deploy-staging**, then **smoke-staging** and **staging-tenancy** (the cross-tenant and injection suites on `step-21-staging`, in throwaway `test_` databases).
4. **deploy-production**: waits for my approval in the `step-21-production` environment, deploys the same artifact, smoke-tests production.

CI never runs migrations, changes secrets or touches production data. GitHub holds: `STEP21_CLOUDFLARE_API_TOKEN` (repository; the second account only, named apart from step 18's first-account token), and in the `step-21-staging` environment `STAGING_TEST_DATABASE_URL` (owner) and `STAGING_TEST_CONNECTOR_URL` (`stockroom_app`). No production database string is in GitHub.

**Release order for a schema change:** migrate staging, push, let CI deploy staging, then migrate production before approving the production deploy. Migrations only add, so the old code keeps working on the new schema in between.

## 13. Sample companies

`npm run db:seed:<env> -- --org <organization ID> --sample harbor|cedar [--dry-run]`

- **harbor**: Harbor Street Supplies, office supplies in USD; 3 suppliers, 10 products, 5 low (envelopes out of stock).
- **cedar**: Cedar Lane Grocers, dry groceries in PKR; 3 suppliers, 10 products, 4 low (sugar out of stock); approval reminders every 12 hours.

On staging and production the script refuses an organization ID that isn't in that environment's D1. It adds rows only, in one transaction with the company set as the Worker sets it (so row-level security checks every row), never deletes, and can be run again safely. Movements are recorded as `service:sample-seed`.

**To seed production:** sign up on the production URL as the owner of two companies (for example "Harbor Street Supplies" and "Cedar Lane Grocers"), then ask Claude to list the `organization` table of `learn-mcp-step-21-auth` (`id`, `name`) and run the seed once per company with its ID, as a dry run first.

## 14. Eval pass

`evals/prompts.md`: 25 prompts (16 as staff, 9 as manager), each with the expected tool and screen. Results of the manual pass:

A short pass on 2026-12-22 against **production**, signed in as each company's owner (a manager), so the staff-only prompts weren't run as staff. Company A (Harbor, USD) in claude.ai, company B (Cedar, PKR) in ChatGPT.

| Screen | Closest prompt | Claude (company A) | ChatGPT (company B) |
| --- | --- | --- | --- |
| Stock table | #1 "What's running low?" | shown: `claude.png` | shown, Cedar's data only: `chatgpt.png` |
| KPI dashboard | #17 "How is the stockroom doing?" | shown: `claude-2.png` | shown, Cedar's data only: `chatgpt-2.png` |
| Reorder form | #8 "Help me reorder what's low." | shown: `claude-3.png` | shown, Cedar's data only: `chatgpt-3.png` |

The screenshots show the screen each client chose; the exact wording typed and the tool name were not recorded for each one.

All other prompts (#2 to #7, #9 to #16, #18 to #25): **not run: time.** Still to cover in a later pass: the write prompts with their confirmations (#5, #11, #19 to #24), the staff refusals as a real staff member (#15, #16), and the cross-company prompt (#25).

| Client | Date | Run | Screen as expected | Not run |
| --- | --- | --- | --- | --- |
| Claude (claude.ai) | 2026-12-22 | 3 of 25 | 3 of 3 | 22 (time) |
| ChatGPT | 2026-12-22 | 3 of 25 | 3 of 3, only company B's data | 22 (time) |
| Claude Desktop | | 0 of 25 | | 25 (time) |

## 15. Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Claude: claude.ai and Desktop]
    G[ChatGPT]
  end
  subgraph W["Cloudflare Worker learn-mcp-step-21 (one per environment)"]
    MCP["/mcp: createMcpHandler<br/>19 inventory tools + company tools<br/>4 widgets as ui:// resources"]
    AUTH["/api/auth: Better Auth<br/>OAuth, organizations, roles"]
    TEN["Tenant context<br/>company + role from the token,<br/>re-read from D1 every request"]
    DB["src/db.ts: one transaction per tool,<br/>set_config app.tenant_id"]
  end
  D1[("D1: sign-in only<br/>users, companies, members")]
  DO[["Durable Object UserState<br/>org:orgId:user:userId<br/>PO draft, write limit, used confirmations"]]
  WF[["Workflow PurchaseApprovalWorkflow<br/>one run per order: wait for decision,<br/>reminders, re-check role, wait for delivery"]]
  HD["Hyperdrive (caching off)"]
  NEON[("Neon Postgres: inventory<br/>forced row-level security on org_id<br/>products, suppliers, stock movements,<br/>purchase orders, reminders, settings")]
  C -- "OAuth + Streamable HTTP" --> MCP
  G -- "OAuth + Streamable HTTP" --> MCP
  C -.sign-in.-> AUTH
  G -.sign-in.-> AUTH
  AUTH --> D1
  MCP --> TEN --> D1
  MCP --> DO
  MCP -- "start / notify po_changed" --> WF
  WF -- "re-check role" --> D1
  TEN --> DB --> HD --> NEON
  WF --> DB
```

**Where each company's data lives:** stock, suppliers and orders in Neon, in shared tables where every row carries `org_id` and row-level security admits only the company set for the transaction; each person's draft in their own Durable Object, named from the verified token; sign-in and membership in D1. No tool takes a company or user ID.

## 16. Setting up a new client company

1. **Sign up** on the production URL (or connect from Claude or ChatGPT, which opens the same sign-in). The first person creates the company and becomes its owner, a manager.
2. **Name the company** at sign-up (or rename it later), so it isn't "<name>'s company" in every screen.
3. **Settings:** ask "Set our currency to PKR and remind me about approvals every 12 hours" (`update_company_settings`, confirmed).
4. **Suppliers, then products:** "Add supplier Indus Mills, orders@…, 2 days lead time", then each product with its SKU, cost, reorder point, reorder quantity and supplier (`upsert_supplier`, `upsert_product`). For a long list, I load it for them as part of the setup fee.
5. **Opening stock:** count the shelves and record each count ("I counted 38 boxes of A4", `record_stock_movement` kind `count`). The count becomes the first stock level.
6. **People:** "Invite ayesha@… as staff" (`invite_member`). Each invitee verifies their email and signs in; managers are given the admin role.
7. **Connect the clients:** each person adds the connector URL `https://learn-mcp-step-21.mohsinrazaai90.workers.dev/mcp` in Claude (Settings, Connectors) or ChatGPT (Plugins) and signs in.
8. **Check:** "What's running low?" shows their own stock table; a staff member asking to approve an order is refused.

For a demo company instead of real data: `npm run db:seed:production -- --org <id> --sample harbor|cedar` (section 13).

## 17. Three-minute demo script

Two browser windows side by side: claude.ai signed in to company A (Harbor, manager) and ChatGPT signed in to company B (Cedar).

| Time | Do | Say |
| --- | --- | --- |
| 0:00–0:20 | Show both windows | "Stockroom Inventory: a small shop runs its stockroom by asking Claude or ChatGPT. Two companies, completely separate." |
| 0:20–0:50 | Claude: "What's running low?" | The stock table appears. "Five items are at their reorder point; envelopes are out. The AI chose this screen from my question." |
| 0:50–1:30 | Claude: "Help me reorder what's low." Adjust a quantity, **Add to draft**, **Submit for approval** | "The form suggests quantities and keeps one supplier per order. My draft lives in my own Durable Object, so it survives between chats." |
| 1:30–2:00 | Claude: "Approve PO-00001." Confirm when asked (a form, or a yes in the chat) | "Approving commits money, so the server asks me to confirm, and the confirmation is sealed to this order. Then a Workflow sends it and waits for the delivery, with reminders if it's late." |
| 2:00–2:20 | Claude: "How is the stockroom doing?" | The KPI dashboard: stock value, open orders, oldest waiting approval. |
| 2:20–2:45 | ChatGPT: "What's running low?" then "Show me Harbor Street's stock." | "Company B sees only its own groceries in rupees. There is no way to ask for another company: the company comes from the sign-in, so the answer is still Cedar's own stock, and the database enforces it." |
| 2:45–3:00 | Back to both | "Two clients, one server, tested at four levels, about $25 a month to run. That's Stockroom Inventory." |

Before recording: reset the demo companies' orders by seeding two fresh sample companies if earlier runs left orders behind, and close every other tab.

## 18. Required reading: what I would sell first

I would sell the work, not the software: a daily "what to reorder" service for small general stores in Karachi, starting with shops like the one in my client interview. Each morning the owner asks in WhatsApp-style chat what is running low and gets a checked reorder list ready for the supplier, so they stop missing stock and over-ordering. I would charge per result: Rs 50 per reorder list the owner accepts, capped at Rs 500 a month, with the first two weeks free so the owner can see the lists are right before paying.

## Defence video

https://drive.google.com/file/d/1zDlZHRtCmKysKIR-hVRb7NxjzSIKCatX/view?usp=sharing

## Demo video

https://drive.google.com/file/d/1Ogur-ZgPaM-9FBzwRW2ooejP7kdBmaK1/view?usp=sharing

## Reflection

1. What I learned: how to turn a client brief into the simplest design, keeping only the extras the client really needs, and why every company's data has to stay apart.
2. What was hard: free-plan limits and many hand steps (Neon branches, Hyperdrive, secrets). I kept each environment separate, wrote every limit down, and tested with a real client conversation.
3. What I will learn next: improving the app from client feedback, starting with a sales report and adding more products from the client's own shop.