# Which screen to show in a monthly review

Stockroom has three screens (MCP Apps widgets). A tool that has one draws it
in apps that show screens; everywhere else the same tool answers in text, and
the review works the same way.

| Screen | Drawn by | Use it in a review for |
| --- | --- | --- |
| Sales chart | `get_sales_summary` | The main picture: the review month beside the month before (`group_by: "month"`). Its buttons let the user switch to products or customers themselves. |
| Orders table | `list_orders` | Backing up the large orders: the month's orders, newest first, with the count and combined value. |
| Order form | `open_order_form` | Not part of a review. Only if the user then asks to enter an order. |

## Order of calls

Call the month chart first and the orders table last, so the user ends on the
table that lists the orders you mention, and the chart stays one scroll up.
The product and customer summaries in between are for your numbers; you don't
need to point the user at those charts.

## When a screen isn't shown

If the app shows no screens, the tools' text answers carry the same numbers.
Then give the month-by-month figures in a short table in your reply, and list
the large orders by order number, date, customer and total.
