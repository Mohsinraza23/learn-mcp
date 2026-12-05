https://learn-mcp-step-05.mr934586.workers.dev/mcp

**Done when:** the migrations take the flat spreadsheet through 1NF, 2NF and 3NF on the step-05 branch, Claude explains the schema and answers business questions from my own company's data through the three read-only tools, no company can see another's rows, and step-05-done is pushed.

# Step 05 notes: Relational databases and normal forms

The server now keeps Stockroom's sales in Neon Postgres instead of KV notes. D1 still holds sign-in data only. Four numbered migrations load a flat sales spreadsheet into `staging.flat_sales` and normalize it step by step into `companies`, `customers`, `categories`, `products`, `sales` and `sale_lines`, with the company (`org_id`) in every key. Three read-only tools sit on top: `describe_schema`, `answer_business_question` and `compare_designs`.

## Status

- [x] Deployed as `learn-mcp-step-05`, with migrations 0001 to 0004 applied to the step-05 branch.
- [x] Works in claude.ai: see [`claude.png`](claude.png).
- [x] Tenant isolation is tested through the real Worker with real tokens (see "How the tests prove it" below).
- [ ] ChatGPT: not tested, because my ChatGPT plan doesn't allow adding a custom MCP server. There is no `chatgpt.png`.

## Run, test and deploy

```powershell
npm run db:status:step05      # which migrations have run on the step-05 branch
npm run db:migrate:step05     # apply the pending ones
npm run typecheck
npm test                      # runs against a throwaway database on the dev branch
npm run deploy
```

`.env` (for the scripts) and `.dev.vars` (for local runs and tests) hold the Neon connection strings, and they are git-ignored. The deployed Worker reads its `DATABASE_URL` and `BETTER_AUTH_SECRET` Wrangler secrets.

## The flat spreadsheet: `staging.flat_sales` (migration 0001)

Migration [`db/migrations/0001_flat_sales.sql`](db/migrations/0001_flat_sales.sql) loads Stockroom's sales history the way it arrives: a spreadsheet export with one row per order line. Every row repeats everything about the company (`org_id`), the customer (name, email, city) and the product (name, category, unit price). `row_no` is the spreadsheet's row number, and the row numbers below point at it.

There are two demo companies, and every name, email and ID is made up:

| Company | `org_id` | Rows |
| --- | --- | --- |
| Harbor Street Supplies (office supplies) | `demo-harbor-supply` | 1 to 11 |
| Cedar Lane Grocers (groceries) | `demo-cedar-grocers` | 12 to 21 |

I ran it on the **dev branch only** with `npm run db:migrate:dev`. The step-05 branch hasn't been touched. Every query output below is real output from the dev branch. The "what if" changes ran inside a transaction that was rolled back, so the table still has its 21 rows. [`test/flat-sales.test.ts`](test/flat-sales.test.ts) checks these same rows on each test run, so this page and the data can't drift apart.

### First, a cell holding several values (rows 5 and 16)

```sql
SELECT row_no, product_name, category, unit_price, quantity
FROM staging.flat_sales
WHERE product_name ~ '[;,]';
```

| row_no | product_name | category | unit_price | quantity |
| --- | --- | --- | --- | --- |
| 5 | Copy paper A4 (box); Stapler; Ballpoint pens (pack of 10) | Paper; Desk tools; Writing | 24.00; 12.50; 3.50 | 1; 2; 4 |
| 16 | Basmati rice 5kg, Cooking oil 1L | Rice and grains, Oils | 9.80, 3.20 | 1, 2 |

One "order line" here is really three lines in row 5 and two in row 16, squeezed into one cell. The two companies even used different separators (`;` and `,`). That's why `unit_price` and `quantity` have to be text: a number column can't hold `24.00; 12.50; 3.50`. It also means you can't add up revenue, count staplers sold or list the categories without first taking the cells apart. Listing Cedar's categories gives `Rice and grains, Oils` as if it were a category of its own. This breaks the first normal form (1NF: one value per cell), and fixing it is the first job of the next prompt.

### Update anomaly: one fact, stored many times, changed in only some places

An **update anomaly** happens when the same fact is copied onto many rows. To change it, you have to change every copy, and if you miss one, the table now says two different things and nothing tells you which is true.

**Aisha Khan's email (Harbor, rows 1, 2, 4 and 10).** Rows 1, 2 and 10 say `aisha.khan@example.com`, but row 4 says `a.khan@example.com`. Someone updated her email on one row only, or typed it differently once.

```sql
SELECT DISTINCT customer_email
FROM staging.flat_sales
WHERE org_id = 'demo-harbor-supply' AND customer_name = 'Aisha Khan';
-- a.khan@example.com
-- aisha.khan@example.com
```

"What is Aisha's email?" now has two answers. A receipt sent to the wrong one is a real bug, and no tool description can fix it.

**Usman Tariq's email (Cedar, rows 14, 17 and 21).** Rows 14 and 21 say `usman.tariq@example.com`, and row 17 says `usman.t@example.com`. It's the same problem in the other company.

**Bilal Ahmed's city (Harbor, rows 3, 6 and 11).** Rows 3 and 11 say Karachi, and row 6 says Lahore. Did he move to Lahore and back, or is one row a typo? The flat table can't say. Fixing it is just as risky: updating only row 3 to Lahore (tried in a transaction, then rolled back) leaves rows 3 and 6 saying Lahore while row 11 still says Karachi. The contradiction just moves to another row.

**A product's price (Stapler: Harbor rows 3, 8 and 10; Dish soap 500ml: Cedar rows 14, 15 and 20).**

| row_no | company | order_date | product_name | unit_price |
| --- | --- | --- | --- | --- |
| 3 | Harbor | 2026-02-14 | Stapler | 12.50 |
| 8 | Harbor | 2026-06-15 | Stapler | **13.75** |
| 10 | Harbor | 2026-06-16 | Stapler | 12.50 |
| 14 | Cedar | 2026-02-02 | Dish soap 500ml | 2.25 |
| 15 | Cedar | 2026-02-03 | Dish soap 500ml | **2.40** |
| 20 | Cedar | 2026-11-03 | Dish soap 500ml | 2.25 |

A stapler cost 13.75 on 15 June and 12.50 the next day. Was that a price rise and a drop, a discount, or a typo? Ask "what does a stapler cost?" and the table gives two answers. Here the right fix is subtle, and the next prompt deals with it. The catalog price is one fact about the product and belongs in one place, the products table. **The price a customer actually paid** on the day is a fact about that sale, and it must not change when the catalog price changes later. So `unit_price` will stay on each order line, as a copy kept on purpose.

### Insert anomaly: you can't record a fact until something unrelated happens

An **insert anomaly** happens when the table's shape forces you to know one thing before you can record another. Here, the only way to record a customer, a product or a category is inside a sale row.

There are no rows to point at, and that's the problem itself. Cedar Lane Grocers starts stocking **Hand sanitizer 250ml** at 1.90, but nobody has bought one yet. There's nowhere to put it. Trying to add a row with only the product filled in fails, because a row is a sale and needs an order:

```sql
INSERT INTO staging.flat_sales (row_no, org_id, product_name, category, unit_price, quantity)
VALUES (22, 'demo-cedar-grocers', 'Hand sanitizer 250ml', 'Household', '1.90', '0');
-- ERROR: null value in column "order_ref" of relation "flat_sales" violates not-null constraint
```

To get past that, you'd have to invent an order, a date and a customer, which makes a fake sale that every revenue total would then include. The same applies to a new customer who signs up before their first order, or a new category with no products sold yet.

### Delete anomaly: deleting one fact deletes others with it

A **delete anomaly** happens when one row is the only place several facts are stored. Delete the row for one reason, and you lose the others as well.

**Row 7 (Harbor):** Omar Farooq's only purchase, and the only sale of the Desk organizer. If that order is cancelled and row 7 is deleted (tried in a transaction, then rolled back):

```sql
DELETE FROM staging.flat_sales WHERE row_no = 7;
SELECT count(*) FILTER (WHERE customer_name = 'Omar Farooq')    AS omar_rows,
       count(*) FILTER (WHERE product_name  = 'Desk organizer') AS desk_organizer_rows
FROM staging.flat_sales;
-- omar_rows 0, desk_organizer_rows 0
```

Cancelling one order also erased the fact that Omar is a customer (his email and city are gone), and that Harbor sells a Desk organizer at 18.00.

**Row 18 (Cedar):** Fatima Noor's only purchase, the only sale of Green tea (100 bags), and the only row in the **Beverages** category. Deleting it (rolled back) makes Cedar's category list shrink to Household, Oils, Rice and grains, and the broken `Rice and grains, Oils`. A whole product category disappears because one order was removed.

Rows 16 (Zainab Ali) and 20 (Aisha Khan at Cedar) are also a customer's only sale, so deleting either of them loses that customer in the same way.

### Not an anomaly: the same person at two companies (rows 1 and 20)

Row 20 is Aisha Khan, `aisha.khan@example.com`, Lahore, buying from **Cedar Lane Grocers**. Rows 1, 2, 4 and 10 are the same person buying from **Harbor Street Supplies**. That's correct, not a contradiction: each company's customer list is its own, and Harbor must never see Cedar's customers. That's why the keys in the normalized tables will include `org_id`.

### What fixes them

Each anomaly comes from storing a fact in more than one row, or only inside a row about something else. The next section moves each fact into a table of its own: customers, categories, products, sales and sale_lines. Then an email is stored once (no update anomaly), a product can exist before its first sale (no insert anomaly), and deleting a sale leaves the customer and the product in place (no delete anomaly).

## Normalizing: 1NF, 2NF and 3NF (migrations 0002 to 0004)

Each normal form is one migration, run on the **dev branch only** with `npm run db:migrate:dev`. The step-05 branch hasn't been touched. `staging.flat_sales` is kept unchanged. The 1NF and 2NF tables are kept in the `staging` schema too, as the "during" pictures. The live data is in the six tables in `public`.

| Table | Rows | Made by |
| --- | --- | --- |
| `staging.flat_sales` | 21 | 0001, the export as it arrived |
| `staging.sale_lines_1nf` | 24 | 0002, first normal form |
| `staging.sales_2nf` / `staging.sale_lines_2nf` | 18 / 24 | 0003, second normal form |
| `companies` / `customers` / `categories` / `products` / `sales` / `sale_lines` | 2 / 9 / 7 / 8 / 18 / 24 | 0004, third normal form |

### First normal form: one value per cell, and a key for every row

**The rule in plain words:** a cell holds one thing, not a list, and every row has a key, a column or set of columns that no other row shares, so you can always point at exactly one row.

**What broke it:** rows 5 and 16 had lists in `product_name`, `category`, `unit_price` and `quantity`. There was also no key that described a sale line: `row_no` only says where the line sat in the spreadsheet.

**What changed** ([0002_first_normal_form.sql](db/migrations/0002_first_normal_form.sql)):
- Each list is split into one row per item, pairing the 1st product with the 1st category, price and quantity, and so on. Before splitting, the migration checks that every row's four lists have the same length, and stops if they don't, because there would be no right way to pair them up.
- The key is `(org_id, order_ref, line_no)`: company, order, line. `source_row_no` remembers which spreadsheet row each line came from.
- Real types: `unit_price` is `numeric(10,2)` (exact money, never a rounded float) and `quantity` is `integer`, with `CHECK`s that a price isn't negative and a quantity is at least 1.

Row 5 became three lines of order HS-1004 and row 16 became two lines of CL-504:

| order_ref | line_no | source_row_no | product_name | category | unit_price | quantity |
| --- | --- | --- | --- | --- | --- | --- |
| HS-1004 | 1 | 5 | Copy paper A4 (box) | Paper | 24.00 | 1 |
| HS-1004 | 2 | 5 | Stapler | Desk tools | 12.50 | 2 |
| HS-1004 | 3 | 5 | Ballpoint pens (pack of 10) | Writing | 3.50 | 4 |
| CL-504 | 1 | 16 | Basmati rice 5kg | Rice and grains | 9.80 | 1 |
| CL-504 | 2 | 16 | Cooking oil 1L | Oils | 3.20 | 2 |

That's 21 rows becoming 24 lines (19 single rows, plus 3, plus 2).

### Second normal form: every fact depends on the whole key

**The rule in plain words:** when a key has several columns, every other column must need all of them. If a column can be worked out from just part of the key, it's about something smaller than the row, and it belongs in a table of its own.

**What broke it:** the 1NF key is `(org_id, order_ref, line_no)`, but `order_date` and the customer's name, email and city only need `(org_id, order_ref)`. Every line of one order has the same date and the same customer. They're facts about the **order**, not the line, and they were repeated on every line of it.

**What changed** ([0003_second_normal_form.sql](db/migrations/0003_second_normal_form.sql)):
- `staging.sales_2nf`, keyed by `(org_id, order_ref)`, holds each order's date and customer once: 18 orders.
- `staging.sale_lines_2nf` keeps only what really depends on the line (product, category, price paid, quantity), with a foreign key to its order.
- The copy uses `SELECT DISTINCT`, which only works because every line of an order agrees on its date and customer. If two lines of one order disagreed, the primary key would refuse the second copy and the migration would stop, instead of quietly picking one.

### Third normal form: nothing depends on a column that isn't the key

**The rule in plain words:** every fact depends on the key and on nothing else. If column B can be worked out from column A, and A isn't the key, then B is a fact about A and belongs in A's own table.

**What broke it:** in `sales_2nf`, the email and city depend on **who the customer is**, not on the order. That's exactly why Aisha Khan's email could differ between her orders: it was stored once per order. In `sale_lines_2nf`, the category depends on **which product** it is, not on the line.

**What changed** ([0004_third_normal_form.sql](db/migrations/0004_third_normal_form.sql)):
- `customers` holds each customer's name, email and city once. `sales` points at the customer by key.
- `categories` holds each category once. `products` holds each product's name, category and list price once. `sale_lines` points at the product by key.
- `companies` holds each company once, and every other table's `org_id` leads back to it.
- Each table has a numbered ID (`GENERATED ALWAYS AS IDENTITY`, so Postgres picks it and nobody can type one in by hand), plus `UNIQUE` rules for the natural keys: one customer per email, one product or category per name, and one sale per order number within a company.
- `CHECK` rules: names aren't empty, emails look like emails and are stored in lower case, prices aren't negative, and quantities are at least 1.
- **Foreign keys say what may be deleted:** deleting a sale also deletes its lines (`ON DELETE CASCADE`, because a line means nothing without its sale). A customer or product that still has sales can't be deleted.
- Indexes on the foreign keys and on `(org_id, sale_date)`, so "this customer's sales" and "sales last month" stay fast as the data grows.

**`org_id` is in every primary key and every foreign key.** A sale line points at a product with the pair `(org_id, product_id)`, not with `product_id` alone. A Harbor sale line can't name a Cedar product, because the pair `('demo-harbor-supply', <Cedar's product id>)` doesn't exist and Postgres refuses the row. The same holds for a sale and its customer, and for a product and its category. This is a database rule, so it holds even if a tool's SQL forgets to filter by company.

**A copy kept on purpose:** `sale_lines.unit_price` looks like it breaks 3NF, because `products.list_price` is also a price. But it's a different fact: what this customer actually paid on that day. Order HS-1007 paid 13.75 for a stapler, and it must still say 13.75 next year, whatever the catalog price becomes. If the line only pointed at `products.list_price`, changing the catalog price would quietly rewrite every past receipt and every past revenue total.

### When the flat data disagreed: the latest sale wins

The flat data contradicts itself, so copying it needed a rule. I chose one rule and used it everywhere, in SQL (`DISTINCT ON … ORDER BY date DESC`):

> **When the same customer's email or city, or the same product's price or category, differs between sales, take the value from the most recent sale. On the same date, the later order number and line wins.**

**Why:** the most recent sale is the best evidence of how things are now. A customer who changed their email or moved shows up with the new details on their next order. A price on the latest sale is the price the shop charges now. The rule is also predictable: anyone can check by hand which value it picks, and it gives the same answer every time the migration runs. Its weakness is that a typo on the most recent row would win. Here it doesn't happen, but with real client data, show the list of conflicts to the client before trusting any rule.

| Conflict | Values in the flat data | Kept | Because the latest sale is |
| --- | --- | --- | --- |
| Aisha Khan's email (Harbor) | `aisha.khan@` (rows 1, 2, 10), `a.khan@` (row 4) | `aisha.khan@example.com` | row 10, HS-1008, 2026-06-16 |
| Usman Tariq's email (Cedar) | `usman.tariq@` (rows 14, 21), `usman.t@` (row 17) | `usman.tariq@example.com` | row 21, CL-509, 2026-11-20 |
| Bilal Ahmed's city (Harbor) | Karachi (rows 3, 11), Lahore (row 6) | Karachi | row 11, HS-1009, 2026-07-21 |
| Stapler list price (Harbor) | 12.50 (rows 3, 5, 10), 13.75 (row 8) | 12.50 | row 10, HS-1008, 2026-06-16 |
| Dish soap 500ml list price (Cedar) | 2.25 (rows 14, 20), 2.40 (row 15) | 2.25 | row 20, CL-508, 2026-11-03 |

The rule picks the **list price** only. Every sale line keeps the price that was actually paid, so row 8's 13.75 and row 15's 2.40 are still on their lines, and the revenue totals don't change.

**Who counts as the same customer:** the flat data has no customer number, and an email can't identify someone when the email itself is what's inconsistent. So within a company, the same **name** means the same customer. That's an assumption, and with real data two people can share a name. A real import would need a customer number from the client's own system.

**The same person at two companies** (Aisha Khan, rows 1 and 20) becomes two separate customers, one per company, each with their own ID. That's what tenant isolation needs: Harbor never sees Cedar's customer.

### The totals still add up

Nothing was lost or counted twice on the way. Worked out by hand from `staging.flat_sales`, and compared with `sales` plus `sale_lines` in [test/normalized.test.ts](test/normalized.test.ts):

**Harbor Street Supplies:** 72.00 + 17.50 + 12.50 + 48.00 + (24.00 + 2 × 12.50 + 4 × 3.50 = 63.00) + 35.00 + 18.00 + 13.75 + 48.00 + 12.50 + 120.00 = **460.25**, from 9 sales, 13 lines and 38 units.

**Cedar Lane Grocers:** 19.60 + 9.60 + 13.50 + 4.80 + (9.80 + 2 × 3.20 = 16.20) + 39.20 + 5.60 + 12.80 + 6.75 + 6.40 = **134.45**, from 9 sales, 11 lines and 30 units.

| org_id | sales | lines | units | revenue |
| --- | --- | --- | --- | --- |
| demo-cedar-grocers | 9 | 11 | 30 | 134.45 |
| demo-harbor-supply | 9 | 13 | 38 | 460.25 |

That's the real output from the dev branch, and it's the same in `staging.sale_lines_1nf`.

### The anomalies, now

| Anomaly (prompt 4) | Why it can't happen now | Test |
| --- | --- | --- |
| Several values in one cell | `quantity` is an `integer` and `unit_price` is `numeric`, so `'1; 2'` is refused (error 22P02) | "several values in one cell" |
| Update: two emails, two cities | Email and city exist in one table only, `customers`, one row per customer. One `UPDATE` changes them for every sale. `UNIQUE (org_id, email)` stops two customers sharing an email | "update anomaly" (two tests) |
| Insert: no product or customer without a sale | `products` and `customers` are tables of their own. Hand sanitizer can be added with no sale invented | "insert anomaly" (two tests) |
| Delete: deleting a sale loses the customer, product or category | Deleting HS-1006 keeps Omar Farooq and the Desk organizer, and deleting CL-506 keeps Beverages. Only the sale's own lines go | "delete anomaly" (two tests) |

Cross-company foreign keys are tested too: a Harbor sale line can't name a Cedar product, a Harbor sale can't belong to a Cedar customer, a Harbor product can't be in a Cedar category, and a row can't name a company that doesn't exist. Each fails with error 23503 (foreign key violation). The tests that change data run inside a transaction that's rolled back, so they leave the data as it was loaded.

### The final tables

```mermaid
erDiagram
  companies ||--o{ customers : "has"
  companies ||--o{ categories : "has"
  categories ||--o{ products : "groups"
  customers ||--o{ sales : "places"
  sales ||--|{ sale_lines : "contains"
  products ||--o{ sale_lines : "is sold in"

  companies {
    text org_id PK "Better Auth organization ID"
    text name
  }
  customers {
    text org_id PK,FK
    integer customer_id PK
    text name
    text email UK "unique per company, lower case"
    text city
  }
  categories {
    text org_id PK,FK
    integer category_id PK
    text name UK "unique per company"
  }
  products {
    text org_id PK,FK
    integer product_id PK
    text name UK "unique per company"
    integer category_id FK
    numeric list_price "catalog price today"
  }
  sales {
    text org_id PK,FK
    integer sale_id PK
    text order_ref UK "unique per company"
    date sale_date
    integer customer_id FK
  }
  sale_lines {
    text org_id PK,FK
    integer sale_id PK,FK
    integer line_no PK
    integer product_id FK
    integer quantity
    numeric unit_price "price paid: copy kept on purpose"
  }
```

Every foreign key includes `org_id`. For example, `sale_lines (org_id, product_id)` references `products (org_id, product_id)`. That's why a row can only ever point at a row in its own company.

## The read-only tools (prompt 6)

Three read-only tools sit on top of the database, as the step README describes. They live in [src/sales/](src/sales/): the Zod schemas in [schema.ts](src/sales/schema.ts), the fixed SQL in [describe.ts](src/sales/describe.ts), [questions.ts](src/sales/questions.ts) and [compare.ts](src/sales/compare.ts), and the tools in [tools.ts](src/sales/tools.ts).

| Tool | Use it when the user asks… | Input |
| --- | --- | --- |
| `describe_schema` | what data exists, how the tables link, why the design is normalized | `table` (optional, one of the seven tables) |
| `answer_business_question` | any question about sales numbers | `question` (one of ten names), optional `from` and `to` (`YYYY-MM-DD`), `limit` (1 to 50, default 10) |
| `compare_designs` | why the old spreadsheet gave wrong or inconsistent answers | `question`: `total_revenue`, `customer_count`, `customer_details` or `product_prices` |

**`describe_schema`** reads the design from Postgres's own catalog, so it always matches what the migrations built. Each table's purpose comes from the `COMMENT ON TABLE` lines in the migrations. For every table it returns the columns (type, required, a note when there is one), the primary key, the foreign keys and the unique rules, plus how many rows the caller's company has. It returns no sample rows, so the answer stays small (practice question 9). It covers the six normalized tables and `staging.flat_sales`. The 1NF and 2NF tables are only steps of the walkthrough, so they're left out.

**`answer_business_question`** takes a question name, never SQL. The ten questions are `monthly_revenue`, `revenue_summary`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `largest_orders` and `price_changes`. Each has one fixed query. Every answer has the same shape: named columns, each with a kind (`text`, `integer`, `money`, `date` or `month`), the rows, and `truncated` when more rows exist than `limit` allowed. If no question fits, the description tells the model to say so rather than guess.

**`compare_designs`** asks one question twice, once of `staging.flat_sales` and once of the normalized tables. It returns both answers, a plain-words list of the differences, the anomaly that caused them, and how normalizing fixes it. The flat queries are written the way someone would naturally query a spreadsheet, because that's what shows the problems.

How they're kept safe and predictable:

- **No SQL from the model, ever.** The model picks a name from an enum, and the server runs the reviewed query behind it. An extra argument such as `sql` or `org_id` is refused with "Unknown argument(s): …", because every input schema is strict.
- **The company comes from the token only.** Every query that reads company data has `WHERE org_id = $1` (and joins on `org_id` too), and `$1` is always `identity.orgId`, from the verified token. No tool has a company, user or tenant input. The catalog queries in `describe_schema` read the design, which is the same for every company, and its row counts are filtered by `org_id = $1`.
- **Read-only.** Every query runs through `database.readOnly`, which wraps it in `BEGIN READ ONLY`. The tools are annotated `readOnlyHint: true`, `idempotentHint: true`, `destructiveHint: false` and `openWorldHint: false`, and every tool has an output schema.
- **Money and dates as text.** Postgres turns them into text before they leave the database (`::numeric(14,2)::text` and `to_char(..., 'YYYY-MM-DD')`), so no floating-point rounding or timezone can change them. Date inputs go in as text and are cast with `::date` in SQL. The average order value is rounded by Postgres, on exact numbers.
- **Bad input is recoverable.** Each rule has its own message that says how to fix it, for example "limit must be a whole number from 1 to 50." or "question must be one of: monthly_revenue, …".
- **A slow database is a clear error, not a hang.** Connecting and each query have a time limit (10 s and 15 s). Past it, the tool answers "could not finish because the sales database did not answer in time ... try the same call again in a few seconds".

### The numbers, worked out by hand

From `staging.flat_sales` (migration 0001). These are what [test/sales.test.ts](test/sales.test.ts) expects. With no `from` or `to`, a question covers all sales.

**`revenue_summary`:** Harbor 9 orders, 38 units, **460.25** (2026-01-08 to 2026-07-21); Cedar 9 orders, 30 units, **134.45**. Harbor from 2026-01-01 to 2026-03-31: HS-1001 (72.00 + 17.50 = 89.50) + HS-1002 (12.50) + HS-1003 (48.00) + HS-1004 (63.00) = **213.00**, 4 orders, 18 units. Harbor on 2026-06-15 alone: HS-1007, 13.75 + 2 × 24.00 = **61.75**. December: 0 orders and **0.00**, not an error.

**`monthly_revenue`, Harbor** (months with no sales are left out):

| Month | Orders | Units | Revenue |
| --- | --- | --- | --- |
| 2026-01 | 1 | 3 + 5 = 8 | 72.00 + 17.50 = 89.50 |
| 2026-02 | 1 | 1 | 12.50 |
| 2026-03 | 2 | 2 + 7 = 9 | 48.00 + 63.00 = 111.00 |
| 2026-04 | 1 | 10 | 35.00 |
| 2026-05 | 1 | 1 | 18.00 |
| 2026-06 | 2 | 3 + 1 = 4 | 61.75 + 12.50 = 74.25 |
| 2026-07 | 1 | 5 | 120.00 |

Together 460.25 and 38 units, the same as the summary.

**`top_products`, Harbor:** Copy paper 72.00 + 48.00 + 24.00 + 48.00 + 120.00 = **312.00** (13 units, 5 orders); Pens 17.50 + 14.00 + 35.00 = **66.50** (19 units); Stapler 12.50 + 25.00 + 13.75 + 12.50 = **63.75** (5 units); Desk organizer **18.00**. Pens sold the most units but rank second, because the ranking is by revenue. From 2026-06-01: Copy paper 168.00, Stapler 26.25. **Cedar:** Basmati rice 19.60 + 9.80 + 39.20 = **68.60**, Cooking oil 9.60 + 6.40 + 12.80 + 6.40 = **35.20**, Dish soap 13.50 + 4.80 + 6.75 = **25.05**, Green tea **5.60**.

**`best_customers`, Harbor:** Bilal Ahmed 12.50 + 35.00 + 120.00 = **167.50**, Aisha Khan 89.50 + 48.00 + 12.50 = **150.00**, Sara Malik 63.00 + 61.75 = **124.75**, Omar Farooq **18.00**. **Cedar:** Usman Tariq 13.50 + 39.20 + 6.40 = **59.10**, Hina Raza 19.60 + 9.60 + 4.80 + 12.80 = **46.80**, Zainab Ali **16.20**, Aisha Khan **6.75**, Fatima Noor **5.60**, together 134.45.

**`revenue_by_category`, Harbor:** Paper **312.00**; Desk tools 63.75 + 18.00 = **81.75** (2 products, 6 units, 5 orders); Writing **66.50**. **`revenue_by_city`, Cedar** (by the customer's current city): Lahore 59.10 + 6.75 = **65.85** (Usman and Aisha, 4 orders), Karachi **46.80**, Peshawar **16.20**, Quetta **5.60**.

**`average_order_value`:** Harbor 460.25 ÷ 9 = 51.138…, so **51.14**; the smallest order is 12.50 and the largest 120.00. Cedar 134.45 ÷ 9 = 14.938…, so **14.94**.

**`repeat_customers`, Harbor:** Bilal (3 orders, 167.50), Aisha (3, 150.00) and Sara (2, 124.75). **`largest_orders`, Harbor:** HS-1009 120.00, HS-1001 89.50, HS-1004 63.00, …

**`price_changes`:** Harbor's HS-1007 sold a Stapler at **13.75** while today's list price is 12.50 (+1.25). Cedar's CL-503 sold Dish soap at **2.40** against 2.25 (+0.15). Both list prices come from the latest sale, the conflict rule above.

**`compare_designs`, Harbor:**

| Question | Flat spreadsheet | Normalized tables | Why |
| --- | --- | --- | --- |
| `total_revenue` | 397.25 from 10 readable rows of 11 | 460.25 from 13 lines | HS-1004 holds "1; 2; 4" in one cell, so a plain SUM can't read it: 63.00 is missing (1NF) |
| `customer_count` | 5 different emails, 4 names | 4 customers | Aisha Khan was typed with two emails (update anomaly) |
| `customer_details` | Aisha: 2 emails; Bilal: Karachi and Lahore | one email and one city each, from the latest sale | Update anomaly |
| `product_prices` | Stapler at 12.50 and 13.75 | list price 12.50, and each line keeps what was paid | The price paid is a copy kept on purpose |

For Cedar, the flat total is 118.25 instead of 134.45 (CL-504 holds "1, 2", so 16.20 is missing), 6 emails for 5 customers (Usman Tariq), and Dish soap at 2.25 and 2.40.

## Seeing the data in your own account: the seed script

When you sign in, Better Auth makes a new company for you with a random organization ID, and it has no sales. [scripts/seed-demo.ts](scripts/seed-demo.ts) copies a demo company's data into your company. It copies both designs: the normalized tables for `answer_business_question` and `describe_schema`, and the staging tables (`flat_sales` and the 1NF and 2NF steps) for `compare_designs`. The copy runs in one transaction, so either all of it lands or none of it does. The copy code is in [scripts/demo-data.ts](scripts/demo-data.ts), and the tests use the same code for their test companies, so it's tested on every run.

**Which branch it targets:** the one you name, like the migrations. There is no default. `npm run db:seed:dev` uses `DEV_DATABASE_URL` (the dev branch), and `npm run db:seed:step05` uses `STEP05_DATABASE_URL` (the step-05 branch), both from `.env`. Seed the branch your deployed Worker's `DATABASE_URL` secret points at. For this step that's step-05, and it needs the migrations applied first (`npm run db:migrate:step05`). After the deploy, I signed in from Claude and seeded my own company on step-05 with Harbor's data: 9 sales, 13 lines, 460.25 revenue and 11 spreadsheet rows, the same as the demo company.

**How to run it:**

1. Sign in to the deployed server from Claude once, so your company exists.
2. Find your company's organization ID in the step's D1 database:

   ```powershell
   npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name, slug FROM organization"
   ```

3. Copy the demo data into it (`--from harbor` is the default; `--from cedar` copies Cedar Lane Grocers, and `--name` sets the company name):

   ```powershell
   npm run db:seed:step05 -- --org <your organization ID>
   ```

4. To start again, remove the copy, then seed again:

   ```powershell
   npm run db:seed:step05 -- --org <your organization ID> --remove
   ```

The script refuses to copy into, or remove, a demo company (`demo-…`), and refuses to copy into a company that already has data, so running it twice never doubles the numbers.

### How the tests prove it

[test/sales.test.ts](test/sales.test.ts) goes through the real Worker with a real token: it signs up three users through the OAuth flow. Alice's company gets a copy of Harbor's data (both designs), Bob's a copy of Cedar's, and Carol's company has none. Then:

- Every number above comes back exactly, as text, for all ten questions and all four comparisons.
- `describe_schema` lists the seven tables with their keys, every link includes `org_id`, and the row counts are the caller's company's only.
- Alice never sees a Cedar customer, product or order, Bob never sees a Harbor one, and Carol sees nothing at all. No input property is a company, user or SQL, and adding `org_id` or `sql` is refused.
- Thirteen kinds of bad input are refused with the message that says how to fix them, including SQL typed in place of a question name.
- The seed copies both designs, refuses a second copy, refuses demo companies and removes everything it copied.
- A server pointed at a database that never answers returns the "did not answer in time" error in under 8 seconds.

## Changes I made

- **A test expected HTTP 200 for an unknown method.** On the 2026-07-28 protocol, a method the server doesn't have (such as `resources/list`, now that the notes resources are gone) returns HTTP 404 with JSON-RPC error -32601. The older 2025-11-25 path still returns 200. The test now expects whichever status each protocol version sends, and still checks the -32601 error.
- **Time limits on every database connection, in `src/db.ts`.** pg's own `connectionTimeoutMillis` and `query_timeout` don't work reliably in the Workers runtime: a 1-second connect limit took 21 seconds when the network dropped the connection, and `client.end()` could hang. `withDeadline` now limits connecting (10 s) and each query (15 s) itself, and `closeWithin` limits closing (2 s). A slow database now gives the model a clear "did not answer in time" error instead of a hang. A test proves it, against an address that never answers.
- **Test files run one at a time** (`fileParallelism: false` in `vitest.config.ts`). All files share one throwaway database, and running them in parallel opened many connections to Neon at once, which my network dropped. Running them in order was gentler and made the results reliable. No test or assertion was weakened.
- **The test companies are deleted after the tool tests.** The tool tests copy demo data into new test companies. Left in place, those copies made the normalized-table tests see extra companies. The tool tests now remove their copies when they finish.
- **My first tool list was replaced by the README's tools.** I first asked for `list_customers`, `sales_summary` and `top_products`. The step README asks for `describe_schema`, `answer_business_question` (ten named questions) and `compare_designs`, so I replaced them. The three old queries were reused as three of the ten questions, and the seed script the README describes was added so my own company has data.

- **Preview URLs are off** (`"preview_urls": false` in `wrangler.jsonc`). The first deploy warned that every deploy also got a preview URL by default. That URL ran the same code with the same secrets and database at a second public address, outside `BETTER_AUTH_URL`. After the redeploy (version `211ef341`), `/mcp` still answers 401 without a token, and the sign-in metadata still loads.

## Known limits

- **ChatGPT was skipped.** My ChatGPT plan doesn't allow adding a custom MCP server, so the server is tested in Claude only.
- **The Worker connects as the Neon owner role.** Every query filters by `org_id` from the verified token and runs in a read-only transaction, but the database itself doesn't enforce the company boundary yet. Step 6 adds a restricted role without `BYPASSRLS`, row-level security on every business table, and Hyperdrive.
- **The seed is run by hand.** A new company starts with no sales until someone runs `npm run db:seed:step05 -- --org <id>`.
- **Only the current city is kept.** `customers.city` holds one value, picked by "latest sale wins", so there is no address history. If Stockroom ever needs to know where a customer lived at the time of an order, that needs its own table of addresses with dates.

## Screenshots

- [`claude.png`](claude.png): Claude explaining the schema and answering a business question from my company's data.

## Reflection

