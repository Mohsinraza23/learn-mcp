---
name: monthly-sales-review
description: Prepares a monthly sales review for the signed-in user's Stockroom company, with a sales chart, the largest orders and a short written summary with recommendations. Use it when the user asks for a monthly review, a month-end report, how last month went, or how sales are tracking against target.
---

# Monthly sales review

A review of one calendar month of the user's company's sales: what happened,
how it compares with the month before, and what to do next. Every number comes
from the Stockroom tools. Never estimate or invent a figure.

## 1. Pick the month

- Use the month the user names. If they say "last month" or name none, use the
  last full calendar month before today.
- Work out `from` (the 1st) and `to` (the last day) as YYYY-MM-DD. Also work
  out the month before it, for the comparison.
- If the user's request is ambiguous ("this quarter", "recently"), ask which
  month they mean before calling any tool.

## 2. Gather the numbers (read-only calls)

1. `get_company_settings`: the currency and the large-sale threshold. If the
   settings aren't set up, say so and report amounts without a currency
   symbol; don't guess one.
2. `get_sales_summary` with `group_by: "month"`, `from` set to the 1st of the
   month before, and `to` set to the last day of the review month. This draws
   the chart and gives both months' revenue, orders and units.
3. `get_sales_summary` with `group_by: "product"` for the review month only:
   the best sellers.
4. `get_sales_summary` with `group_by: "customer"` for the review month only:
   the biggest customers.
5. `list_orders` with the review month's `from` and `to`, first page only.
   Its totals say how many orders there were and their combined value. Point
   out the orders at or above the large-sale threshold. Don't page through
   every order: the first page and the totals are enough for a review.

If the company also has the `company-playbook` skill, load it and compare the
month with its sales targets, and name any sign-off step that applies to what
you recommend.

If a tool returns an error, follow what its text says. If a month had no sales,
say so plainly and skip steps 3 to 5.

## 3. Show it

See `references/widgets.md` for which screen to leave the user looking at.
In short: the month chart from step 2 is the main picture; the orders table
from step 5 backs up the large-order list. Don't call a tool again just to
redraw a screen you already have.

## 4. Write the summary

Keep it short: five to eight sentences, then up to three recommendations.

- **Headline:** the month's revenue, orders and units, in the company's
  currency, and the change from the month before as an amount and a
  percentage.
- **What drove it:** the top two or three products and customers, by name.
- **Large orders:** how many reached the threshold, and the biggest one.
- **Against target:** only if the playbook gives a target. Say "met", "missed
  by …" or "no target set". Never make one up.
- **Recommendations:** up to three, each tied to a number above, such as
  following up with a customer whose orders fell. A recommendation that needs
  someone's approval under the playbook's sign-off steps says so.

Money is exact text from the tools: copy it as given, and do arithmetic only
for the change between months, rounded to whole units of the currency.

## Rules that always hold

- The review covers the signed-in user's company only. Never ask for, accept
  or mention another company's ID or data.
- Every tool here only reads. Don't create orders or change settings as part
  of a review. If the user then wants to act on a recommendation, use the
  tool for that action on its own, and confirm with them first as that tool's
  description says.
