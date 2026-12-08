Live `/mcp` URL: https://learn-mcp-step-09.mr934586.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps

**Done when:** in Claude, the deployed server shows the orders table, the sales chart and the order form for the signed-in company's data only; every tool a widget calls re-checks the caller's company; untrusted text shows as text; a client without widgets still gets a full text answer; all the tests pass; and the reflection is added.

## Resources

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-09` |
| D1 (sign-in) | `learn-mcp-step-09-auth` |
| KV (settings) | `learn-mcp-step-09-settings`, bound as `SETTINGS` |
| Neon, development and tests | branch `step-08-dev` (this step changes no tables, and tests make their own throwaway databases) |
| Neon, production | branch `step-09` (`neondb` + `stockroom_enterprise`), created from `step-08` |
| Hyperdrive | `learn-mcp-step-09-db` (`neondb`) and `learn-mcp-step-09-enterprise-db` (`stockroom_enterprise`), both as `stockroom_app`, caching off |

`compatibility_date` is `2026-12-06`, not the step's UTC date (`2026-12-08`): the workerd that comes with wrangler 4.170.0 refuses any later date.

My company on the deployed server (`dsEk…G5cG`, shared tier) holds a copy of Harbor Street Supplies in `neondb`: 4 customers, 4 products (all with a description and a `bge-m3` description embedding), 9 sales, 13 lines, 3 policy documents and 16 passages. `/mcp` answers `401` with a `WWW-Authenticate` header when there is no token.

## The widgets

Three fixed screens (book lesson 20.10): the model picks one per request by calling its tool, and the tool's result fills it. Each tool names its screen in `_meta.ui.resourceUri` (registered with ext-apps' `registerAppTool`), and the server serves the three `ui://` resources with `registerAppResource` (`src/widgets/resources.ts`).

| Widget | Resource | Tool it links to | What it shows | What it calls back |
| --- | --- | --- | --- | --- |
| Orders table | `ui://stockroom/orders-table.html` | `list_orders` | The company's orders, newest first: order number, date, customer, lines, units and total, with how many match and their value | **Show more orders** calls `list_orders` with the same filters and the `nextCursor` |
| Sales chart | `ui://stockroom/sales-chart.html` | `get_sales_summary` | Bars of revenue (or total spent) by month, product or customer, with the totals for the range | **By month / By product / By customer** call `get_sales_summary` with a new `group_by` and the same range |
| Order form | `ui://stockroom/order-form.html` | `open_order_form` (new, read-only, no arguments) | A form with the company's own customers and products (up to 200 each), the order number, the date and the lines | **Create order** calls `create_order` |

The tool descriptions say which screen each one shows and which requests it is for ("show me last month's orders" → table; "how are sales going by month" → chart; "I want to enter a new order" → form), and point to the other tool when it fits better.

**Build.** `npm run build:widgets` (`scripts/build-widgets.ts`) builds each widget in `widgets/` with Vite and `vite-plugin-singlefile` into one self-contained HTML file (about 455 KB with React and the ext-apps runtime), because the host's iframe blocks any script or style from elsewhere. It writes them into `src/widgets/html.generated.ts` (git-ignored build output), which the Worker imports as strings. `dev`, `deploy`, `test` and `typecheck` all run it first. The build fails if a widget's source uses `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval` or `window.openai`, if a built widget still loads anything from outside, or if one is over 900 KB.

**Standard APIs only.** The widgets use only `@modelcontextprotocol/ext-apps` (`useApp`, `useHostStyles`, `callServerTool`, `updateModelContext`), nothing Claude-only or ChatGPT-only. They follow the host's light or dark theme and CSS variables, and the host's safe-area insets.

## How a widget calls a tool back, and how the company is re-checked

```
widget --callServerTool--> host --tools/call (the user's own token)--> /mcp
```

1. The widget calls `app.callServerTool({ name, arguments })`. It sends only the tool's own arguments (filters, cursor, `group_by`, or the order). It holds no company or user ID and never sends one.
2. The host forwards the call to `/mcp` on the user's own connection, so it arrives exactly like a call the model makes.
3. The server checks the bearer token, re-reads the user's membership and role from the database, and resolves the company from the token (`src/tenant.ts`), for every call.
4. The tool runs inside `database.forTenant(...)`: one transaction with the company set for row-level security, plus the `org_id = $1` filters.
5. Arguments naming a company or user (`org_id`, `user_id`, …) are refused as unknown arguments, and a `list_orders` cursor is bound to the company and user it was given to, so the widget's **Show more orders** can't page through anyone else's orders.

After the order form creates an order, or the chart is regrouped, the widget tells the model quietly with `updateModelContext`, so a follow-up question refers to what the user did.

**Proof.** `test/tenancy/widgets.test.ts` sends each widget's callback as each of the two test companies (shared A against dedicated B, and back): the form lists only the caller's customers and products; **Show more orders** refuses the other company's cursor; the chart's regrouping answers for the caller only; **Create order** can't use the other company's customer or product and saves nothing. Each check has a positive control (the company sees its own data). The cross-tenant suite also checks that the three widget resources are the same HTML for both companies and name neither, and that a `ui://` URI naming the other company is refused.

## How untrusted text is rendered

Customer and product names are typed by people, so a widget puts them on the page only as text: React's normal `{text}` rendering escapes them, and the widgets never use `dangerouslySetInnerHTML` or any other HTML sink (the build refuses them). Money and dates stay the exact text the server sent.

- `widgets/test/untrusted-text.test.tsx` renders all three widgets with names such as `<img src=x onerror=alert(1)>`, `<script>…</script>` and `"><svg onload=…>`, and checks that each shows escaped, with no element, no event handler and no `javascript:` link.
- `test/tenancy/widgets.test.ts` stores a customer named `<img src=x onerror=alert(1)> "Evil" & Co` and checks that `open_order_form` passes it through unchanged as data: making it harmless is the widget's job.

## A text answer behind every screen

Every tool keeps returning a short text summary plus `structuredContent`. A client that doesn't show widgets ignores `_meta.ui` and shows the text. `open_order_form`'s text says how to carry on without the form: ask the user for the order number, the customer's email and each product with its quantity, confirm, then call `create_order`.

## Tests

| Suite | Result |
| --- | --- |
| Widget rendering (`npm run test:widgets`, Node) | 13 of 13 |
| Tenancy (`test/tenancy/`: cross-tenant, lifecycle, policy search, widgets) | 58 of 58 |
| The other Worker tests (22 files) | 329 of 329 (2 timed out on a slow phone-hotspot connection in the full run, and passed when rerun alone) |

## Changes I made, and why

- **The widgets' result schemas are in their own module (`src/sales/results.ts`).** The widgets check every result against the same Zod schemas as the server's `outputSchema`. They first imported `src/sales/schema.ts`, which also bundled every tool's input schema and its model-facing example text (such as "Stapler") into every widget. The cross-tenant marker check caught it. Now the widgets import only the result schemas, so they carry no example text, and each is about 10 KB smaller. `schema.ts` re-exports them, so the server code is unchanged.
- **Stale test counts and lists fixed.** `test/tenant-router.test.ts` expected 11 tables with forced row-level security; step 8 added `policy_documents` and `policy_passages`, so it is 13 (all forced). `test/data-matrix.test.ts` and `test/tools.test.ts` pin the tool list, so they now include `open_order_form`, with a data-matrix check that the form shows only the company's own customers and products. The two "no resources" tests now check the three fixed widget resources instead. `test/tools.test.ts`'s `send` helper now puts the URI in `Mcp-Name` for `resources/read`, as the 2026-07-28 protocol requires.
- **`stockroom_app`'s password rotated on the `step-09` branch.** The previous one had been exposed in a chat. A new random 256-bit password was set with the owner connection (Neon accepts only a plaintext password, not a SCRAM hash; `pg_stat_statements` isn't installed on `neondb`, so the statement was not recorded there), checked by signing in to both `neondb` and `stockroom_enterprise`, then given to both Hyperdrive configs with `wrangler hyperdrive update`. It was never printed or written to a file. Both configs were then checked with `wrangler hyperdrive get`.

## Known limits

- **ChatGPT not tested.** My ChatGPT plan doesn't allow custom MCP servers, so there is no `chatgpt.png`. The widgets use only the standard MCP Apps APIs, so nothing in them is Claude-specific, but that is unverified in ChatGPT.
- **Claude Desktop not tested.** Only claude.ai on the web.
- `create_order` has no role check: any member of the company may create an order (as in step 8). The company itself is re-checked on every call.
- The order form lists at most 200 customers and 200 products by name; past that it says so, and the order can be given in the chat instead.

## Screenshots

- `claude.png`: the orders table in Claude, with **Show more orders** and the text answer below it.
- `claude-chart.png`: the sales chart, revenue by month, with the month, product and customer buttons.
- `claude-form.png`: the order form, with its text fallback below it.

## Reflection

1. What I learned: an MCP App is a fixed React screen served as a ui:// resource; the tool points to it, the host shows it in a sandbox, and the widget calls tools back through the host with the user's own token.
2. What was hard: the network blocked Neon's port and a password leaked into a chat. I got past it by switching to a hotspot and rotating the password without anyone seeing it.
3. What I will learn next: skills over MCP (step 10), and recording my step 8 defence video.