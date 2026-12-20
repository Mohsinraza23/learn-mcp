---
name: monthly-sales-review
description: Prepares a monthly sales review for the signed-in user's Stockroom company, with the month's key figures, a best-sellers chart, the largest orders and a short written summary with recommendations. Use it when the user asks for a monthly review, a month-end review or a month's sales written up. If they only ask how a month went, get_sales_kpis alone answers that.
---

# Monthly sales review

A review of one calendar month of the user's company's sales: what happened,
how it compares with the month before, and what to do next. Every number comes
from the Stockroom tools. Never estimate or invent a figure.

## 1. Pick the month

- Use the month the user names. If they say "last month" or name none, use the
  last full calendar month before today.
- Work out `from` (the 1st) and `to` (the last day) as YYYY-MM-DD. The first
  tool finds the month before by itself.
- If the user's request is ambiguous ("this quarter", "recently"), ask which
  month they mean before calling any tool.

## 2. Gather the numbers, and show them

Call these three in this order. Each opens one screen, and together they are
the review's dashboard. `references/widgets.md` says why these three.

1. `get_sales_kpis` with the month's `from` and `to`: revenue, orders, units
   and average order beside the month before, and progress against the monthly
   target if one is set.
2. `get_sales_summary` with `group_by: "product"` and the same `from` and
   `to`: the chart of best sellers.
3. `answer_business_question` with `question: "largest_orders"` and the same
   `from` and `to`: the biggest orders, with their customers.

Then call `get_company_settings`, which opens no screen: the currency and the
large-sale threshold. If the settings aren't set up, say so and report amounts
without a currency symbol; don't guess one. Point out the orders at or above
the threshold.

Don't call any other tool with a screen during the review, and don't call one
of these again just to redraw it.

If the company also has the `company-playbook` skill, load it and compare the
month with its sales targets, and name any sign-off step that applies to what
you recommend.

If a tool returns an error, follow what its text says. If a month had no sales,
say so plainly after the first call and skip the rest.

## 3. Write the summary

Keep it short: five to eight sentences, then up to three recommendations.

- **Headline:** the month's revenue, orders and units, in the company's
  currency, and the change from the month before as the percentage
  `get_sales_kpis` gives.
- **What drove it:** the top two or three products, and the customers behind
  the largest orders, by name.
- **Large orders:** which of the orders shown reached the threshold, and the
  biggest one. If the result says it was cut short, say "at least".
- **Against target:** only if `get_sales_kpis` or the playbook gives a target. Say "met", "missed
  by …" or "no target set". Never make one up.
- **Recommendations:** up to three, each tied to a number above, such as
  following up with a customer whose orders fell. A recommendation that needs
  someone's approval under the playbook's sign-off steps says so.

Money and percentages are exact text from the tools: copy them as given. If
`get_sales_kpis` says the period is unfinished, say the month isn't over.

## Rules that always hold

- The review covers the signed-in user's company only. Never ask for, accept
  or mention another company's ID or data.
- Every tool here only reads. Don't create orders or change settings as part
  of a review. If the user then wants to act on a recommendation, use the
  tool for that action on its own, and confirm with them first as that tool's
  description says.
