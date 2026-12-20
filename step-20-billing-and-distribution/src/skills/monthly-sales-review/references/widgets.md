# Which screens a monthly review opens

A review opens exactly three screens (MCP Apps widgets), one per question a
manager asks, in this order. In an app that shows no screens the same tools
answer in text, and the review works the same way.

| # | The manager asks | Tool | Screen |
| --- | --- | --- | --- |
| 1 | How did the month go? | `get_sales_kpis` | Key figures: revenue, orders, units and average order beside the month before, and the monthly target |
| 2 | What sold? | `get_sales_summary`, `group_by: "product"` | Sales chart of the best sellers. Its buttons let the user switch to months or customers themselves |
| 3 | What should I look at? | `answer_business_question`, `largest_orders` | Sales answer, as a table of the biggest orders |

`get_company_settings` and the `company-playbook` skill give you the currency,
the threshold and the targets. They open no screen.

## Screens that aren't part of a review

| Screen | Tool | Only if the user then asks |
| --- | --- | --- |
| Orders table | `list_orders` | to see every order, or one customer's |
| Order form | `open_order_form` | to enter an order |
| Report status | `get_report_status` | about a report over many months |

## When a screen isn't shown

The tools' text answers carry the same numbers. Then give the key figures in a
short table in your reply, list the top products, and list the largest orders
by order number, date, customer and total.
