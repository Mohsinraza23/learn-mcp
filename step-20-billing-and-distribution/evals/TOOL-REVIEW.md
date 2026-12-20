# Review of the whole tool set

Read from the 31 definitions in [tools.json](tools.json), before any eval result, except row 10, which comes from the manual pass on 2026-12-14. These are **predictions and proposals**. Nothing has been renamed, merged or removed: I decide after the manual pass, and a row there that fails is better evidence than anything here.

The prompt that would show each problem is named, so the manual pass tests the prediction.

| # | Tools that overlap | What Claude may get wrong | Proposed fix | Tested by |
| --- | --- | --- | --- | --- |
| 1 | `get_sales_summary`, `answer_business_question` | Three of the ten named questions (`monthly_revenue`, `top_products`, `best_customers`) are the chart's three groupings. The same request may open a chart one day and give text the next. | **Merge those three away:** remove them from `answer_business_question`, and say in its description that totals by month, product or customer are `get_sales_summary`. Seven distinct questions stay. | S1, S2, S4 |
| 2 | `start_sales_report`, `generate_sales_report` | Both start a background report. One takes a year and waits for approval, the other takes any months and returns the report. Nothing in the names says so, and "a report for 2026" fits both. | **Rename** to `start_year_end_report` and `build_period_report`. Say in each description when to use the other one: neither mentions it today. | R1, R3 |
| 3 | `list_recent_events`, `list_orders`, `list_audit_log` | All three can answer "what's new?". Events are what happened to the business, the audit log is who used which tool, orders are the records. `list_orders` claims "recent sales" in its description. | **Reword, no rename:** take "recent sales" out of `list_orders`, and point "what's new" to `list_recent_events`. | E1, E3 |
| 4 | `create_order`, `open_order_form`, `add_to_draft`, `submit_draft` | Four ways to begin an order. `add_to_draft` never mentions the form, and the form never mentions drafts, so an unfinished order could go to either. | **Reword:** one shared rule in the three entry points. Everything known: `create_order`. The user wants to fill it in: `open_order_form`. Details arrive over several messages: `add_to_draft`. | O1, O2, O3 |
| 5 | `get_company_settings`, `get_sales_target`, `update_company_playbook` | Three things are called a target or threshold: the monthly target, the size that makes one order large, and the playbook's `sales_targets`, which are only text. Claude may save a monthly target in the playbook, where no event ever fires. | **Reword and rename one argument:** `sales_threshold` becomes `large_order_total`. The playbook's description says its targets are notes, and that `set_sales_target` sets the real one. | E2 |
| 6 | `describe_schema`, `compare_designs` | They explain step 5's flat spreadsheet and database design. A sales manager never asks for that, yet both definitions are read in every chat. | **Remove both** from the product, or keep `compare_designs` only while the old spreadsheet is still in use. This is the clearest cut. | S7 |
| 7 | `get_import_status`, `get_report_status` | Two status tools, each with an ID. The names are clear, and the ID comes with its own instructions. | **Leave as they are.** | R2, R5 |
| 8 | `search_sales_policy`, `find_products` | Both search by meaning. "Paper" occurs in a returns rule and in a product. | **Leave as they are:** the descriptions separate them well. Look again if P1 or P4 fails. | P1, P4 |
| 9 | `list_my_companies`, `list_company_members` | "Who is in my company" and "which companies am I in" sit close together. | **Leave as they are.** | C2, N1 |
| 10 | `list_my_companies`, before `create_order`, `start_sales_report` and `invite_member` | **Seen in the manual pass:** Claude checks which company it is in before it starts something. The call is harmless, but it adds a step to every write and made O2, R1 and C1 fail. | **Reword, no rename.** See "Proposed fix for row 10" below. | O2, R1, C1 |

## Proposed fix for row 10

For later: nothing has been changed yet. A likely reason is that the description of `list_my_companies` says it marks the company this connection works in, and the writing tools speak of "the company this connection works in" without saying that it is already settled. That is a guess from reading them, not something the test proves.

- **`list_my_companies`**, add at the end: "Don't call it before another tool to check the company: every tool already works in this connection's company and no other."
- **`create_order`, `start_sales_report` and `invite_member`**, add: "The company is already set by the connection, so there is nothing to look up first."

Try the first change alone, because it is one sentence in one tool. Then run O2, R1 and C1 again in new chats, and N1 too, where calling `list_my_companies` is fine and should stay possible. Add the second change only if the first isn't enough.

## The set as a whole

- **31 tools is a lot to choose from.** The fixes in rows 1 and 6 bring it to 29 with fewer near-twins, which matters more than the number.
- **Sentences repeated in many descriptions** ("Counts toward the per-user limit of 20 write-tool calls per minute", "Covers this company only") cost tokens in every chat and don't help Claude choose. The server enforces both anyway, so they could move to the error text.
- **Renaming has a price.** A name in a saved Claude project, a skill or the events' `next_steps` stops working. Any rename has to change `evals/prompts.json`, the skills and the widgets that call the tool in the same commit.

## No prompt covers

`npm run evals -- --check` prints the tools no prompt expects. They are left out because they repeat a pattern that is covered (`remove_member` is like `invite_member`), or because their first call can't be judged alone (`approve_report` needs a finished report).

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| 1 to 9 | To be decided | The manual pass covered only 10 of the 30 prompts |
| 10 | Left for later | No tool or description is changed in this step |
