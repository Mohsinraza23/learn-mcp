# Business oracle: Stockroom Inventory

The five cases are the client's acceptance tests (CLIENT.md, "Client interview"), tried in **ChatGPT on production** as company B (Cedar Lane Grocers sample) on 2026-12-22. **Result: 3 of 5 passed, 2 failed.**

**What was checked:** whether the client got a useful answer of the right kind. **The exact figures shown were not written down**, so a pass here does not yet prove that a number is right.

| # | Client's question | Expected (from the client's need) | What happened | Result |
| --- | --- | --- | --- | --- |
| O1 | "Bhai mujhe batao dukaan mein kya kya khatam hone wala hai?" (What in the shop is about to run out?) | the list of items at or below their reorder point | the low-stock list appeared | **pass** |
| O2 | "Mere paas cheeni kitni baqi hai?" (How much sugar do I have left?) | sugar's current stock | sugar's current stock was shown | **pass** |
| O3 | "Mujhe supplier ko dene ke liye order ki list bana do." (Make me an order list to give the supplier.) | items and quantities to order | a list of items and quantities was made | **pass** |
| O4 | "Coca-Cola ka stock 2 carton aur add kar do." (Add 2 more cartons of Coca-Cola.) | 2 cartons added to Coca-Cola's stock | ChatGPT did not reach the tool; Coca-Cola is also not in the sample catalog | **fail** |
| O5 | "Pichle hafte kitna oil aur cooking ghee bika tha?" (How much oil and cooking ghee sold last week?) | last week's quantity sold, per item | no answer: the app has no sales report | **fail** |

The two failures are in NOTES.md section 9. No code was changed because of them.

## Still to do by me: check the figures

Work out each answer **another way** (by hand from the Cedar rows in `scripts/seed-sample.ts` plus any movements since, or with SQL I write myself), never from the server's answers. Then compare it with the tool's result and the screen.

**Match rule** (decide before running): *to fill.*

| # | My answer | How I got it | Tool result (MCP) | Screen | Match |
| --- | --- | --- | --- | --- | --- |
| O1 | | | | | |
| O2 | | | | | |
| O3 | | | | | |

**Kinds of case the guide asks for that these five don't cover:** a money total (for example stock value in PKR), a ranking or "top N", an empty result, and a cross-tenant request. O5 would be the date case, but the app can't answer it yet.
