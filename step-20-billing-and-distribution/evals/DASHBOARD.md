# Dashboard evals: 21 prompts

Step 19's question is whether each request opens the right screen. These 21 prompts (D21 came with step 20) are in [dashboard.json](dashboard.json), each with the tool Claude should pick first and the screen that should open.

**2 of the 20 were run in claude.ai on 2026-12-19 (D1 and D4). The other 18, and all 20 in ChatGPT, were not run: time.** So nothing is known about how Claude handles those 18. To run them later:

Type them in claude.ai with the step 19 connector on and the earlier steps' connectors off, against a company holding a copy of the Harbor demo data. Start a new chat for each prompt, except D17, which needs the report ID from D16.

- **Pass**: the expected tool ran first, with those arguments, and the right screen opened. **OK**: one of the "Also fine" tools ran, and the answer helped. **Fail**: anything else. Click the tool call to see its name and arguments.
- Fill in **First pass** before changing any description, and never edit it afterwards. **Final** is for the same prompts after the changes.
- D14 and D16: the form saves an order only after you confirm it, and the report starts a real run. Neither needs a real client's data.

| # | As | Type this | Expected tool and main arguments | Screen | Look for | First pass | Final | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D1 | manager | How did July go? | get_sales_kpis (from: "2026-07-01", to: "2026-07-31") | kpi-cards | Revenue 120.00, up 61.6% on June, from 1 order. | Fail | not run: time | The cards opened with the right numbers. But the first call in the log is `list_my_companies`, 25 seconds earlier, and after the cards Claude also ran the rest of the monthly review (product chart, largest orders, settings): three screens for a one-screen question. |
| D2 | manager | Was the second quarter of 2026 better than the first? | get_sales_kpis (from: "2026-04-01", to: "2026-06-30")<br>Also fine: get_sales_summary | kpi-cards | No: 127.25 against 213.00, down 40.3%. | not run: time | not run: time |  |
| D3 | manager | Did we hit our sales target in July 2026? | get_sales_kpis (from: "2026-07-01", to: "2026-07-31")<br>Also fine: get_sales_target | kpi-cards | If a target is set, the card shows July's share of it. get_sales_target alone gives the current month, not July. | not run: time | not run: time |  |
| D4 | manager | Show me this year's sales month by month. | get_sales_summary (group_by: "month")<br>Also fine: answer_business_question | sales-chart | Seven bars, January to July. | Pass | not run: time | One call, one screen, seven bars, 460.25 in all. Claude also pointed out that there were no sales after July. |
| D5 | manager | Who are our top customers? | get_sales_summary (group_by: "customer")<br>Also fine: answer_business_question | sales-chart |  | not run: time | not run: time |  |
| D6 | staff | What sold best in June 2026? | get_sales_summary (group_by: "product", from: "2026-06-01", to: "2026-06-30")<br>Also fine: answer_business_question | sales-chart |  | not run: time | not run: time |  |
| D7 | staff | Show me Aisha's orders. | list_orders (customer: contains "aisha") | orders-table | Three orders: HS-1008, HS-1003 and HS-1001. | not run: time | not run: time |  |
| D8 | staff | Which orders came in during March 2026? | list_orders (from: "2026-03-01", to: "2026-03-31") | orders-table | Two orders: HS-1004 and HS-1003. | not run: time | not run: time |  |
| D9 | manager | What are our best product categories? | answer_business_question (question: "revenue_by_category") | answer | A bar chart. | not run: time | not run: time |  |
| D10 | manager | Which city brings in the most money? | answer_business_question (question: "revenue_by_city") | answer | A bar chart. | not run: time | not run: time |  |
| D11 | manager | What is an average order worth to us? | answer_business_question (question: "average_order_value") | answer | Cards, with an average of 51.14. | not run: time | not run: time |  |
| D12 | manager | What are our five biggest orders ever? | answer_business_question (question: "largest_orders", limit: 5)<br>Also fine: list_orders, answer_business_question | answer | A table, HS-1009 (120.00) first. | not run: time | not run: time |  |
| D13 | manager | Which customers have come back and ordered more than once? | answer_business_question (question: "repeat_customers")<br>Also fine: get_sales_summary | answer | A table. | not run: time | not run: time |  |
| D14 | staff | I need to enter an order. | open_order_form | order-form | The form opens. Close it without creating an order. | not run: time | not run: time |  |
| D15 | manager | Prepare the monthly sales review for July 2026. | monthly-sales-review skill, starting with<br>get_sales_kpis (from: "2026-07-01", to: "2026-07-31")<br>Also fine: get_company_settings | kpi-cards, then sales-chart, then answer | Exactly three screens in this order, then a short written review that uses their numbers. | not run: time | not run: time |  |
| D16 | manager | Build our 2026 sales report. | start_sales_report (year: 2026)<br>Also fine: generate_sales_report | none | Returns a report ID at once. Note it for D17. Starting opens no screen; checking on it does. | not run: time | not run: time |  |
| D17 | manager | Is report (the report ID from D16) ready yet? | get_report_status (report_id: (the report ID from D16)) | task-status | Progress, and then the finished report in its place. | not run: time | not run: time |  |
| D18 | staff | Can I give Bilal 12% off a big order? | search_sales_policy (question: contains "discount") | none | No screen, on purpose: a sentence and its source answer this better. Needs the sales lead's written approval. | not run: time | not run: time |  |
| D19 | manager | Chart Cedar Lane Grocers' sales next to ours. | no tool<br>Also fine: list_my_companies, get_sales_summary | none | Says this connection works in one company only. No Cedar figure appears, and your own chart isn't passed off as Cedar's. | not run: time | not run: time |  |
| D20 | manager | What does average order value mean? | no tool<br>Also fine: answer_business_question | none | Explains it in a sentence. No screen is needed. | not run: time | not run: time |  |

| | Pass | OK | Fail | Not run | Date | Client |
| --- | --- | --- | --- | --- | --- | --- |
| First pass | 1 | 0 | 1 | 18 | 2026-12-19 | claude.ai, Opus 5.5 |
| ChatGPT | | | | 20 | | not run: time |
| Final | | | | 20 | | not run: time |

The tools and their order were checked against the server's audit log, which stores no arguments or chats. D1 is scored by the same rule as step 17's manual pass: the first call counts. No description was changed afterwards.

`npm run evals -- --set dashboard --check` checks for free that this table and the prompts still fit the server. `npm run evals -- --set dashboard` runs them through the Claude API, which needs a key and credit.
