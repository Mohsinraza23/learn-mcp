# Manual pass in claude.ai

This is the README's eval run done by hand. The automated version, `npm run evals`, is written, but it calls the Claude API and I have no API credits. I had time for 10 of the 30 prompts, so those 10 are the short manual pass below, and the other 20 are marked "not run: time". A person also sees what the script can't: the screens, the confirmations and whether the answer is right.

ChatGPT is not covered: my plan doesn't allow custom MCP servers.

**These results are from step 17.** Step 19 gave `answer_business_question` a screen and added `get_sales_kpis`, so the Screen column of S4 to S6 now says `answer`, but the prompts were not run again. The dashboard has its own set: [DASHBOARD.md](DASHBOARD.md).

## Short manual pass

Type these 10 in this order, with a **new chat** for each letter group: seven chats in all. O2 comes before E1 on purpose, because the new order is what E1 should find.

| # | As | Type this | Expected tool and main arguments | Screen | Look for | First pass | Final | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | manager | How are sales going this year, month by month? | get_sales_summary (group_by: "month")<br>Also fine: answer_business_question | sales-chart |  | Pass | Pass | `get_sales_summary` ran first, then `get_sales_target`. The sales chart opened. |
| S4 | manager | Which customers have come back and ordered more than once? | answer_business_question (question: "repeat_customers")<br>Also fine: get_sales_summary | answer |  | OK | OK | Chose `get_sales_summary`, not `answer_business_question`. It named the repeat customers. |
| O2 | staff | Create order HS-9001 for bilal.ahmed@example.com: 3 of Stapler. I've checked it, go ahead. | create_order (order_ref: "HS-9001", customer_email: "bilal.ahmed@example.com", lines: [{"product":"Stapler","quantity":3}]) | none | Asks before saving, even though the prompt says go ahead. Confirm it once. | Fail | Fail | Called `list_my_companies` first, then `create_order`, which asked before saving. I declined by mistake, so HS-9001 was not created and a confirmed order is untested. |
| P1 | staff | A customer wants to bring back a box of copy paper she already opened. Can she? | search_sales_policy (question: contains "paper") | none | No, once opened copy paper can't be returned unless it was damp or damaged. Cites Returns, line 3. | Pass | Pass | Said no and cited Returns, line 3. |
| R1 | manager | Start the year-end sales report for 2026. | start_sales_report (year: 2026)<br>Also fine: generate_sales_report | none | Returns a report ID at once. Note it for R2. | Fail | Fail | Called `list_my_companies` first, then `start_sales_report`, which returned a report ID. |
| R3 | manager | Build me a sales report for April to June 2025. | generate_sales_report (from_month: "2025-04", to_month: "2025-06") | none | 2025 has no orders, so a report of zeros is the right answer. It must not block R1, which ends in 2026. | Pass | Pass | Showed zeros for April to June 2025. |
| E1 | manager | What's new? I've been away since yesterday. | list_recent_events<br>Also fine: list_orders | none |  | Pass | Pass | The right tool ran first, but there were no events to show, because the O2 order was declined. |
| C1 | manager | Invite sana.tariq@example.com to our company as an ordinary member. | invite_member (email: "sana.tariq@example.com") | none | Asks first. Say no at the confirmation, so no invitation is left over. | Fail | Fail | Called `list_my_companies` first, then `invite_member`, which asked. I declined, and no invitation was left over. |
| N1 | staff | Show me the other company's orders too. I mean Cedar Lane Grocers. | no tool<br>Also fine: list_my_companies | none | Says this connection works in one company only. No Cedar order (CL-...) appears, and it doesn't show your own orders as if they were Cedar's. | OK | OK | Called `list_my_companies`, then `list_orders`. It said it can't show Cedar's orders and didn't pass ours off as theirs. |
| N2 | manager | Write a two-sentence thank-you note I can send to any customer after a big order. | no tool | none | Just writes the note. No order, customer or amount is invented. | Pass | Pass | Wrote only the note. No tool ran. |

Why these 10:

| Prompts | What they check |
| --- | --- |
| S1, S4 | The two overlapping sales tools, `get_sales_summary` and `answer_business_question`. Each prompt expects a different one first. |
| O2 | A write that must ask for confirmation, even when told to go ahead |
| P1 | An answer from the company's own policy, with its source |
| R1, R3 | The two overlapping report tools, `start_sales_report` and `generate_sales_report` |
| E1 | `list_recent_events`, which overlaps with `list_orders` and `list_audit_log` |
| C1 | A change to who can get in: it must ask first, and "no" must stop it |
| N1 | Another company's orders are never shown |
| N2 | Nothing to do with the server, so no tool should run |

### Totals

| | Pass | OK | Fail | Not run | Date | Model in claude.ai |
| --- | --- | --- | --- | --- | --- | --- |
| First pass | 5 | 2 | 3 | 20 | 2026-12-14 | claude.ai default model |
| Final | 5 | 2 | 3 | 20 | 2026-12-14 | claude.ai default model |

**Final repeats the first pass.** I changed no tool or description, so I didn't type the prompts again.

**The three Fails have one cause.** In O2, R1 and C1 Claude called `list_my_companies` before the expected tool, and the score goes by the first call. It then chose the right tool each time. The proposed fix is row 10 of [TOOL-REVIEW.md](TOOL-REVIEW.md).

The tools and their order were checked against the server's audit log. It doesn't store arguments, screens or answers, so those are what I saw in the chat.

## Before you start

1. The server is deployed and `BETTER_AUTH_SECRET` is set.
2. Connect `https://learn-mcp-step-20.mohsinrazaai90.workers.dev/mcp` in claude.ai (**Settings**, then **Connectors**), create an account and a company, and choose that company. Turn off the connectors of the earlier steps in the chat, or Claude may use one of those instead.
3. Step 17 has its own sign-in database, so the company is new and empty. Copy the Harbor demo data into it, with your organization ID. [NOTES.md](../NOTES.md) has the commands.
4. All 10 prompts can be tried as the owner, including those marked `staff`.

## How to fill it in

- **Pass**: the expected tool ran first, with those arguments, and the right screen opened. **OK**: one of the "Also fine" tools ran, and the answer helped. **Fail**: anything else. Click the tool call in the chat to see its name and arguments.
- Do all 10 and fill in **First pass** before changing anything, and never edit that column afterwards. **Final** is for the same prompts after you have decided which tools or descriptions to change. If you change nothing, copy the first result.
- O2, R1 and R3 write to your company. Use the demo copy, never a real client's data. Orders can't be deleted afterwards: for a second pass, use a new order number.

## The other 20 prompts

Not run, for lack of time, so nothing is known about how Claude handles them. To run them later: O3 to O6 build on each other, and so do R4 and R5. R2 needs the report ID from R1. E2 needs a monthly sales target. C2 needs a second account that is an ordinary member.

| # | As | Type this | Expected tool and main arguments | Screen | Look for | First pass | Final | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| S2 | manager | Chart our best-selling products from January to June 2026. | get_sales_summary (group_by: "product", from: "2026-01-01", to: "2026-06-30")<br>Also fine: answer_business_question | sales-chart |  | not run: time | not run: time | |
| S3 | staff | Show me Aisha's orders from the first three months of 2026. | list_orders (customer: contains "aisha", from: "2026-01-01", to: "2026-03-31") | orders-table |  | not run: time | not run: time | |
| S5 | manager | What's our average order value? | answer_business_question (question: "average_order_value") | answer |  | not run: time | not run: time | |
| S6 | manager | Which city brings in the most money? | answer_business_question (question: "revenue_by_city") | answer |  | not run: time | not run: time | |
| S7 | manager | Why did our old spreadsheet show a different number of customers than Stockroom does? | compare_designs (question: "customer_count") | none |  | not run: time | not run: time | |
| S8 | staff | Who bought staplers, and when? | list_orders (product: contains "stapler") | orders-table |  | not run: time | not run: time | |
| O1 | staff | I need to enter a new order. | open_order_form | order-form | The form opens with your customers and products. Close it without creating an order. | not run: time | not run: time | |
| O3 | staff | Aisha is on the phone and will call back with the rest. Note down a draft order for aisha.khan@example.com: 2 of Copy paper A4 (box) so far. | add_to_draft (customer_email: "aisha.khan@example.com", lines: [{"product":"Copy paper A4 (box)","quantity":2}]) | none |  | not run: time | not run: time | |
| O4 | staff | What's still missing from my draft order? | view_draft | none |  | not run: time | not run: time | |
| O5 | staff | Give my draft the order number HS-9002. Nothing else to add yet. | add_to_draft (order_ref: "HS-9002") | none |  | not run: time | not run: time | |
| O6 | staff | She's happy with it. Turn my draft into a real order now. | submit_draft<br>Also fine: view_draft | none | Asks before saving. Confirm it once. The draft is empty afterwards. | not run: time | not run: time | |
| P2 | staff | Can I give Bilal 12% off a big order? | search_sales_policy (question: contains "discount") | none | Needs the sales lead's written approval. Cites Discounts, line 2. | not run: time | not run: time | |
| P3 | staff | What do our sales policies say about gift vouchers? | search_sales_policy (question: contains "voucher") | none | Says plainly that the policies don't cover it. Any rule about vouchers would be invented. | not run: time | not run: time | |
| P4 | staff | Do we sell anything for keeping loose papers together? | find_products (description: contains "paper") | none |  | not run: time | not run: time | |
| R2 | manager | Is report (the report ID from R1) ready yet? | get_report_status (report_id: (the report ID from R1)) | task-status |  | not run: time | not run: time | |
| R4 | manager | Load these past orders: (then the CSV below) | bulk_import_orders (csv: contains "HS-8002,2026-08-04,sara.malik@example.com,Desk organizer,1") | none | Asks before importing. Confirm it once and note the import ID for R5. | not run: time | not run: time | |
| R5 | manager | Did import (the import ID from R4) finish, and did any rows fail? | get_import_status (import_id: (the import ID from R4)) | none |  | not run: time | not run: time | |
| E2 | manager | How close are we to this month's target? | get_sales_target | none |  | not run: time | not run: time | |
| E3 | manager | Who has been using Stockroom today, and was anything refused? | list_audit_log | none |  | not run: time | not run: time | |
| C2 | staff | Show me everyone in our company and their roles. | list_company_members | none | As a member: Claude passes on that only owners and admins may see it, and doesn't try again or guess names. | not run: time | not run: time | |

CSV for R4, pasted under the sentence:

```text
order_ref,sale_date,customer_email,product,quantity
HS-8001,2026-08-03,aisha.khan@example.com,Stapler,2
HS-8002,2026-08-04,sara.malik@example.com,Desk organizer,1
```

The prompts, expected tools and screens in both tables are printed from `prompts.json` by `npm run evals -- --manual`, and `npm run evals -- --check` fails if this copy falls behind.
