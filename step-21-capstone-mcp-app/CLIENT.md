# Client: *to fill: business name*

**Template.** Everything in *italics* is to fill from the real conversation with the client (a real small business, or a classmate playing one). Nothing here is the client's answer yet; don't fill a blank with a guess.

| | |
| --- | --- |
| Business | *to fill* |
| Contact and role | *to fill* |
| What they sell, to whom | *to fill* |
| People who would use it (staff, managers) | *to fill* |
| Interview date | *to fill* |
| Demo date | *to fill* |
| Acceptance testing date | *to fill* |

## 1. Discovery: a 30-minute interview

Ask in this order, write their words down, and ask "can you show me?" wherever there's a sheet, a notebook or a WhatsApp group to look at.

**How they track stock today (10 minutes)**

| # | Question | Their answer |
| --- | --- | --- |
| 1 | Walk me through what happens when a delivery arrives. Who writes what down, where? | |
| 2 | How do you know how much of something you have right now? How sure are you of that number? | |
| 3 | When did you last run out of something a customer wanted? What happened? | |
| 4 | When did you last order too much of something? What did it cost you? | |
| 5 | How often do you count the shelves, and how long does it take? | |
| 6 | How many products, suppliers and locations do you have? | |

**How ordering works (10 minutes)**

| # | Question | Their answer |
| --- | --- | --- |
| 7 | Who decides to reorder, and how do they decide how many? | |
| 8 | Who has to approve an order before it goes to the supplier? Is there an amount below which nobody needs to approve? | |
| 9 | How long does an order usually wait for approval? What happens when the approver is busy? | |
| 10 | How do you place the order with the supplier (phone, WhatsApp, email, a portal)? | |
| 11 | How do you notice a late delivery, or a short one? | |

**People, tools and what success looks like (10 minutes)**

| # | Question | Their answer |
| --- | --- | --- |
| 12 | Who would use this every day, and who only sometimes? Who must NOT be able to approve orders or change prices? | |
| 13 | Do your people use Claude or ChatGPT today? On phones or computers? | |
| 14 | What other software holds this data (accounting, point of sale)? Must anything flow into it? | |
| 15 | If this works, what will be different in three months? How would you measure it? | |
| 16 | What would make you stop using it? | |
| 17 | What do you pay today for the way you do it (software, a clerk's hours, losses)? | |

**What I heard** (my summary, read back to them at the end): *to fill: the three problems that matter most to them, in their words.*

## 2. Proposal (one page)

**The problem**, in their words: *to fill from the interview.*

**What I will set up**

- Stockroom Inventory for *business name*, used from Claude or ChatGPT by *number* people, with their own sign-in.
- Their products, suppliers and opening stock loaded *(from their sheet / counted together)*.
- Staff can: see stock and what is low, record sales, receipts and counts, build a purchase order and submit it, confirm a delivery.
- Managers can also: approve, reject or cancel orders, write off stock, change products, suppliers and settings.
- Every order waits for a manager, with reminders every *hours* hours; late deliveries are flagged after *days* days.
- A 30-minute training call, and the setup steps written down for them.

**Out of scope** (this proposal does not include):

- Placing orders with suppliers automatically (the manager still sends the order).
- More than one stock location; partial deliveries (a short delivery is recorded by hand).
- Email or SMS reminders (reminders show in the app).
- A link to their accounting or point-of-sale software.
- Online payment through the app (invoiced monthly).
- *to fill: anything else they asked for that isn't in the product.*

**Timeline:** *to fill: setup in N days after their product list arrives; acceptance testing on date.*

**Done when:** the five acceptance tests in section 5 pass with them, on their own data.

## 3. Price, and the costs behind it

| | Price |
| --- | --- |
| Setup (loading products and opening stock, training call) | **$150 once** *(adjust after the interview)* |
| Monthly, Starter (up to 5 people) | **$39 a month** |
| Monthly, Team (up to 20 people) | **$79 a month** |

**What it costs me to run** (all customers share it, NOTES.md section 8): Cloudflare Workers Paid about $5 a month, Neon about $19 a month at most, storage under $1. About **$25 a month in total**, the same for one customer or twenty, and $0 while the free plans are enough.

**Why this price:** *to fill after the interview, from what they told me a stock-out, an overstock or a stuck order costs them (questions 3, 4, 9 and 17). The price should be well below that.*

**Payment terms:** *to fill.*

## 4. Demo notes

Shown using the demo script in NOTES.md section 17, on *their data / a sample company*.

| What I showed | What they said or did | Change requested | Decision (now / later / no) |
| --- | --- | --- | --- |
| Stock table ("What's running low?") | | | |
| Reorder form and submitting a draft | | | |
| Manager approval with confirmation | | | |
| KPI dashboard | | | |
| Another company can't see their data | | | |

**Overall reaction:** *to fill.*

## 5. Acceptance tests

Written with the client, in their words, before they try it. Each is run by them on their own data. The oracle cases in `verification/oracle.md` are taken from these.

| # | In the client's words | How we check it | Result | Date | Notes |
| --- | --- | --- | --- | --- | --- |
| AT1 | *to fill* (for example about seeing what is low) | *to fill* | to be tested with the client | | |
| AT2 | *to fill* (for example about building and submitting an order) | *to fill* | to be tested with the client | | |
| AT3 | *to fill* (for example about who may approve) | *to fill* | to be tested with the client | | |
| AT4 | *to fill* (for example about a figure being right, such as stock value) | *to fill* | to be tested with the client | | |
| AT5 | *to fill* (for example about their data staying private) | *to fill* | to be tested with the client | | |

**Sign-off:** *to fill: their name, the date, and "accepted" or what is left.*


## Client interview (filled in)

Interview with: Ahmed Bhai, a family member playing a general-store owner, Karachi
Date: 22 December 2026

### Discovery
1. How do you keep track of stock? → Mostly in a register. New stock gets written down, but not every item is kept up to date, and some is guesswork.
2. When do you find out something is running out? → When a customer asks and the shelf is empty. Oil, sugar and biscuits run out suddenly.
3. How do you order from suppliers, and what's hard about it? → By WhatsApp or phone. Hard to remember how much of each item is needed, so sometimes too much is ordered and sometimes something important is missed.
4. How much time does it take each day? → Half an hour to an hour. On busy days the stock count gets skipped.
5. What would you pay per month if this worked in a chat? → Rs 500 to 1,000 a month if I can ask on my phone what is running low and get a supplier list. It must be simple.

### Demo feedback
"This is very useful. If I just ask 'What's running low?' and it tells me what to order, it saves me a lot of time. But the stock information must be correct, or I lose money."

### Acceptance tests (in the client's words, tried in ChatGPT as Cedar)
1. "Bhai mujhe batao dukaan mein kya kya khatam hone wala hai?" → Passed: the low-stock list appeared.
2. "Mere paas cheeni kitni baqi hai?" → Passed: sugar's current stock was shown.
3. "Mujhe supplier ko dene ke liye order ki list bana do." → Passed: a list of items and quantities to order was made.
4. "Coca-Cola ka stock 2 carton aur add kar do." → Failed: ChatGPT did not reach the tool, and Coca-Cola is not in the sample catalog.
5. "Pichle hafte kitna oil aur cooking ghee bika tha?" → Failed: the app tracks stock, not sales, so it has no sales report.

### Client's final comment
"If the system really works and I don't have to keep writing in the register, I'll pay Rs 500 a month. But first let me use it free for a few days, then we'll talk about money."