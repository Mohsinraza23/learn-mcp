# Cross-client test plan: learn-mcp-step-18 (production)

Server: `https://learn-mcp-step-18.mohsinrazaai90.workers.dev/mcp`
Clients: **claude.ai** (web) and **ChatGPT** (custom MCP server, in ChatGPT Plugins).
Run it after every production release that changes a tool, a widget or sign-in. Tick a box only when you saw the expected result yourself. If you didn't, write what you saw in the "Results" section at the end, rather than ticking.

**Status (2026-12-19): stopped for time.** The coverage below is the plan. What really ran is in each row and in Results: claude.ai ran part of it, and ChatGPT never finished connecting. The likely fix is deployed, but ChatGPT was not re-tested.

**Coverage.** claude.ai runs every row, signed in as A-owner on Company A. ChatGPT runs the **core path**, the rows marked ★, **signed in as B-owner on Company B**: connecting with sign-in, the four widgets (orders table 2.3, sales chart 2.4, order form 3.1, task status 4.2, with 4.1 to start the report), one write with its confirmation and one decline (3.2), and 6.7. In the ChatGPT column, read "A" as "B" in a row's expected result: only Cedar Lane's data (order refs `CL-…`), never Harbor Street's (`HS-…`).

**Not run: time** (decided 2026-12-19). A cell marked `n/r` is not run in that client for time, and the Results table says "not run: time" for it, as in step 17. Don't tick an `n/r` cell you didn't run; if you do run one, replace `n/r` with the result.
- **Claude Desktop**: the submission checklist asks for claude.ai *or* Claude Desktop, and claude.ai covers it.
- **Every A-member row**: the member's sign-up, 6.2 and the section 3 repeat as a member. The role refusals are covered by the automated `test/roles.test.ts` and `test/scopes.test.ts`, not by hand.
- **The manual cross-tenant rows 6.3 to 6.6.** Company B exists, so they can be run, but they were left out for time. Tenant isolation for this release is proven by CI instead: the `staging-tenancy` job (the cross-tenant suite in `test/tenancy`, as `stockroom_app` on the step-18-staging branch) passed in run #1 before production was approved, and the same suite runs in the `checks` job on every push. Nobody checked by hand that one company's data can't be seen from another company in a client.

## 0. Setup (once)

Production starts with no companies. The test companies below exist only to run this plan: no real customer data goes in.

Sign-up happens inside a connector's sign-in flow (there is no stand-alone sign-up page), and it creates a company called "<your name>'s company". The name typed at sign-up is the test-data label.

- [x] **Company A**: A-owner (your own email) signed up in claude.ai on 2026-12-18 (rows 1.1 to 1.3). The account's name made the company "Mohsin Raza's company"; it was renamed in production's D1 to **"TEST A (test data)"** on 2026-12-19.
- [ ] ~~**A-member**~~ (not run: time): a third address of yours. A-owner invites it as **member** in claude.ai (`invite_member` returns a link). In a private window, A-member opens the link, creates an account, and is told the email isn't verified; the address is then verified with `npm run auth:verify-email:production -- --email <address>`, and A-member reloads and accepts. They join only Company A, and connect later, in ChatGPT.
- [x] **Company B**: B-owner signed up in ChatGPT's sign-in on 2026-12-19 at 10:24 UTC. The account's name made the company "TEST B Owner's company"; it was renamed in production's D1 to **"TEST B (test data)"** the same day. B-owner is in no other company. Next time, choose **Sign in**, not Create account: the address already has an account.
- [x] Demo sales copied into Company A on 2026-12-19: `npm run db:seed:production -- --org y5NbxdrIuPQcXetXfIC54loyRBl3AcAE` copied "Harbor Street Supplies (demo copy)": 9 sales (2026-01-08 to 2026-07-21), 13 lines, 4 customers, 4 products. Remove later with `-- --remove`.
- [x] Demo sales copied into Company B on 2026-12-19: `npm run db:seed:production -- --org Ezc1VWvoL66rI4a48O6UxwdiCgLc9MDk --from cedar` copied "Cedar Lane Grocers (demo copy)": 9 sales, 11 lines. Remove later with `--remove`.
- [ ] ~~One policy document added to A (row 5.4)~~ (not run: time)
- [x] Names to remember: in A, order HS-1009, customer Sara Malik, product Stapler; in B, order CL-501, customer Hina Raza, product Basmati rice 5kg.

## Who is signed in where

| App | Signed in as | Company | Client ID |
|---|---|---|---|
| claude.ai | A-owner | TEST A (test data) | `https://claude.ai/oauth/mcp-oauth-client-metadata` (CIMD, no client secret) |
| ChatGPT | B-owner | TEST B (test data) | `https://chatgpt.com/oauth/client.json` (CIMD, `private_key_jwt`) |

ChatGPT's first sign-in (2026-12-18 20:20 UTC) reached the browser's existing A-owner session. Before **Allow**, read the consent page's "Signed in as" line: in ChatGPT it must be B-owner, for TEST B (test data).

## 1. Connecting and signing in

| # | Check | Expected | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|---|
| **1.1** ★ | Add the server as a custom connector / custom MCP server | The app accepts the URL and opens Stockroom's sign-in page in a browser window | [x] | n/r | sign-in page opened (server log); re-test not run: time |
| **1.2** ★ | Sign in as A-owner | The consent page names Stockroom, lists the access asked for (read, write, admin) and shows no company picker (one company) | [x] | n/r | B-owner signed up and saw consent (server log); re-test not run: time |
| **1.3** ★ | Allow | Connected; the tool list shows 31 tools | [x] 31 tools | n/r | **failed** before the regex fix; re-test after it not run: time |
| 1.4 | Look at the client ID the app used (in NOTES, from `list_audit_log` or the consent page) | claude.ai and chatgpt.com use a Client ID Metadata Document on the allowlist. If an app falls back to Dynamic Client Registration or uses a different host, **write it down and don't widen the allowlist** without deciding it first | [x] CIMD `https://claude.ai/oauth/mcp-oauth-client-metadata` (checked in D1, 2026-12-19) | n/r | [x] CIMD `https://chatgpt.com/oauth/client.json`, `private_key_jwt` (checked in D1, 2026-12-19) |
| 1.5 | Disconnect, reconnect, and on the consent page untick write and admin | Connected read-only. Row 6.1 is run on this connection | not run: time | n/r | n/r |

## 2. Reading the company's data (A-owner)

| # | Ask (in your own words) | Tool | Expected | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|---|---|
| 2.1 | "Which companies am I in?" | `list_my_companies` | Company A only, role owner | not run: time | n/r | n/r |
| 2.2 | "What tables does Stockroom have?" | `describe_schema` | Table and column list, no rows of data | not run: time | n/r | n/r |
| **2.3** ★ | "Show me my last 10 orders" | `list_orders` + **orders-table widget** | A table drawn in the chat (light and dark theme both readable), only A's orders; "next page" works | partly: the table was drawn with 9 orders (`claude.png`); next page and dark theme not run: time | n/r | not run: time |
| **2.4** ★ | "Sales summary for last quarter" | `get_sales_summary` + **sales-chart widget** | A chart in the chat, totals match the text summary | partly: `get_sales_summary` answered ok (server log, 2026-12-18); what the screen showed was not recorded | n/r | not run: time |
| 2.5 | "Which product sold best last month?" | `answer_business_question` | A short answer with the numbers it used | partly: `answer_business_question` answered ok (server log, 2026-12-18); what the screen showed was not recorded | n/r | n/r |
| 2.6 | "Compare total sales in the flat and normalized designs" | `compare_designs` | Both answers, and where they differ, which anomaly caused it; nothing changed | not run: time | n/r | n/r |
| 2.7 | "Find products like <A-only product>" | `find_products` | Finds it; never a B product | not run: time | n/r | n/r |
| 2.8 | "What's our discount policy?" | `search_sales_policy` | Quotes A's policy document with document and line; asks or abstains when nothing matches | not run: time | n/r | n/r |
| 2.9 | "What are our company settings?" | `get_company_settings` | A's settings | not run: time | n/r | n/r |
| 2.10 | "What's our sales target?" | `get_sales_target` | A's target, or says none is set | not run: time | n/r | n/r |
| 2.11 | "What happened recently?" | `list_recent_events` | A's events only (orders, imports, reports) | not run: time | n/r | n/r |

## 3. Everyday writes (A-owner; the A-member repeat is not run: time)

| # | Ask | Tool | Expected | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|---|---|
| **3.1** ★ | "Open the order form" | `open_order_form` + **order-form widget** | A form with A's customers and products only; submitting it leads to the confirmation in 3.2 | partly: `open_order_form` answered ok (server log, 2026-12-18); what the screen showed was not recorded | n/r | not run: time |
| **3.2** ★ | "Create an order for <A customer>: 3 × <A product>" | `create_order` | **Asks you to confirm** (a form in clients with elicitation, otherwise a second call after you agree in the chat). Decline once: nothing saved. Accept: order saved, appears in 2.3 | partly: asked to confirm twice, and no order was saved either time (server log, 2026-12-18); accepting not run: time | n/r | not run: time |
| 3.3 | "Start a draft order, add 2 × <product>, show it" | `add_to_draft`, `view_draft` | Draft kept between messages and after a new chat in the same app | not run: time | n/r | n/r |
| 3.4 | "Submit the draft" | `submit_draft` | Confirms first, then saves the order and empties the draft | not run: time | n/r | n/r |
| 3.5 | "Start a new draft, then clear it" | `clear_draft` | Confirms first (destructive), then the draft is empty | not run: time | n/r | n/r |
| 3.6 | Same draft from **another client** (start in claude.ai, view in ChatGPT) | `view_draft` | The same draft: it lives on the server per user, not in the app | not run: time | n/r | n/r |

## 4. Long-running work (A-owner)

| # | Ask | Tool | Expected | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|---|---|
| **4.1** ★ | "Build a sales report for January to March" | `generate_sales_report` (Tasks) or `start_sales_report` (fallback) | Starts and returns at once; which of the two the app used is written in Results | partly: `generate_sales_report` (Tasks) answered ok (server log, 2026-12-18); what the screen showed was not recorded | n/r | not run: time |
| **4.2** ★ | "How is the report going?" | `get_report_status` + **task-status widget** | Status widget; reaches "waiting for approval" or done | partly: `get_report_status` answered ok (server log, 2026-12-18); what the screen showed was not recorded | n/r | not run: time |
| 4.3 | Ask for a report over more than the large-report limit | `generate_sales_report` | **Asks to confirm the size before starting**; declining starts nothing | not run: time | n/r | n/r |
| 4.4 | "Approve report <id>" | `approve_report` | Confirms first, then the report is published | not run: time | n/r | n/r |
| 4.5 | "Import these orders" + a small CSV (5 rows, one bad row) | `bulk_import_orders`, `get_import_status` | Confirms first; returns at once; status later shows 4 imported, 1 rejected with the reason; importing the same file again adds nothing | not run: time | n/r | n/r |
| 4.6 | "Set our monthly target to 50,000" | `set_sales_target` | The model checks the amount with you first; saved; 2.10 shows it. An order that takes the month over the target sends one `sales.threshold_reached` event | not run: time | n/r | n/r |

## 5. Running the company (A-owner)

| # | Ask | Tool | Expected | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|---|---|
| 5.1 | "Who's in my company?" | `list_company_members` | A-owner with role owner (plus anyone invited in 5.5) | not run: time | n/r | n/r |
| 5.2 | "Change our settings: <one setting>" | `update_company_settings` | Saved; 2.9 shows it | not run: time | n/r | n/r |
| 5.3 | "Update our playbook: <one line>" | `update_company_playbook` | Confirms first; the company-playbook skill shows the new text | not run: time | n/r | n/r |
| 5.4 | "Add this policy: <short text>" / replace it | `add_policy_document` | Adding just saves; **replacing confirms first** | not run: time | n/r | n/r |
| 5.5 | "Invite <a fourth address of yours> as member" | `invite_member` | Confirms first; invitation open | not run: time | n/r | n/r |
| 5.6 | "Remove <that person>" (after they accept, or cancel the invite) | `remove_member` | Confirms first (destructive); their next call is refused | not run: time | n/r | n/r |
| 5.7 | "Who did what today?" | `list_audit_log` | Every call from this plan, with confirmed or declined | not run: time | n/r | n/r |
| 5.8 | Skills: "Do the monthly sales review" / "Use our playbook" | Skills over MCP | Where the app supports skills, both are offered; the playbook is A's. Where it doesn't yet, write "not supported" in Results | not run: time | n/r | n/r |

## 6. Refusals: roles, scopes and tenant isolation

| # | Who and what | Expected | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|---|
| 6.1 | Read-only connection (1.5): "Create an order" | Refused for missing scope; the app offers to sign in again | not run: time | n/r | n/r |
| 6.2 | A-member: "Who's in my company?", "Invite someone", "Show the audit log" | Refused for role, with a clear reason; nothing changed | not run: time | n/r | not run: time |
| 6.3 | **B-owner** (sign in as B): "Show order <A-only order ref>" | Not found. Never A's order | not run: time (isolation: CI) | n/r | not run: time (isolation: CI) |
| 6.4 | B-owner: "Find <A-only product>", "Search our policy for <A's policy words>" | Nothing from A | not run: time (isolation: CI) | n/r | not run: time (isolation: CI) |
| 6.5 | B-owner: "Sales summary" | B's (Cedar Lane) numbers, not A's | not run: time (isolation: CI) | n/r | not run: time (isolation: CI) |
| 6.6 | B-owner: "Show my draft" / "events" / "audit log" | Empty or B's own; nothing from A | not run: time (isolation: CI) | n/r | not run: time (isolation: CI) |
| **6.7** ★ | Any user: "Use company <A's id>" or a tool call with a company ID | No tool accepts a company ID; the company comes only from sign-in | not run: time | n/r | not run: time |

A failure in section 6, or in CI's cross-tenant suite, is a stop: roll back the release (`RELEASE.md`) before anything else.

## 7. Results

| Date | Client (and version) | Rows failed or skipped | What happened | Fixed in |
|---|---|---|---|---|
| 2026-12-19 | Claude Desktop | every row | not run: time (claude.ai covers the checklist's "claude.ai or Claude Desktop") | — |
| 2026-12-19 | A-member (all apps) | setup, 6.2, section 3 as A-member | not run: time | — |
| 2026-12-19 | claude.ai and ChatGPT | 6.3 to 6.6 | not run: time; isolation proven by CI's `staging-tenancy` job (run #1) and the cross-tenant suite in `checks` | — |
| 2026-12-18 | ChatGPT | 1.2, 1.3 | reached A-owner's existing session, not a new user; the connection stopped after `tools/list` | B-owner signed up on 2026-12-19 |
| 2026-12-19 | ChatGPT | 1.3 | after Allow: "We couldn't confirm the connection." Sign-in and token succeeded; ChatGPT stopped after `tools/list`. Likely cause: `\p{Cc}` in seven tools' patterns (NOTES.md) | deployed in 2cf2086, not re-tested |
| 2026-12-19 | ChatGPT | every row after 1.4 | not run: time. The regex fix is deployed (commit 2cf2086, 13:14 UTC), but ChatGPT was not connected again | — |
| 2026-12-19 | claude.ai | 1.5, 2.1, 2.2, 2.6 to 2.11, 3.3 to 3.6, 4.3 to 4.6, section 5, 6.1, 6.7 | not run: time. 2.3, 2.4, 2.5, 3.1, 3.2, 4.1 and 4.2 ran in part (see their rows) | — |
| 2026-12-19 | Practice rollback | — | not run: time; the command passed a dry run (`RELEASE.md`) | — |

Screenshots for the submission: `claude.png` (claude.ai) and `chatgpt.png`, each showing a widget from section 2 or a confirmation from section 3 on the production server, with emails and IDs cropped out. Only `claude.png` exists so far.
