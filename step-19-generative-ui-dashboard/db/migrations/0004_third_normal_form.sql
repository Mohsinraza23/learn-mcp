-- 0004: third normal form (3NF), and the tables the server will use.
--
-- The rule: no column may depend on another column that isn't the key. Every
-- fact depends on the key, the whole key, and nothing but the key.
--
-- The 2NF tables still break it:
--   staging.sales_2nf (key: org_id, order_ref)
--       customer_email and customer_city depend on customer_name (who the
--       customer is), not on the order. That's why Aisha Khan's email can
--       differ between her orders: it is stored once per order.
--   staging.sale_lines_2nf (key: org_id, order_ref, line_no)
--       category depends on product_name, not on the line.
--
-- So customers, products and categories each get their own table, and orders
-- and lines point at them by key. Every fact now has exactly one home.
--
-- Two more decisions, both from book lesson 19.7:
--   * Every business table has org_id in its primary key, and every foreign
--     key includes org_id. A sale line in one company therefore cannot point
--     at a product in another company: the pair (org_id, product_id) simply
--     does not exist there, and Postgres refuses the row.
--   * sale_lines.unit_price is a copy kept on purpose. It looks like it
--     breaks 3NF (products.list_price holds a price too), but it's a different
--     fact: the price this customer actually paid on that day. It must not
--     change when the catalog price changes later.
--
-- The ID columns use GENERATED ALWAYS AS IDENTITY: Postgres numbers new rows
-- itself, and nobody can type an ID in by hand.

-- ---- The tables -----------------------------------------------------------

-- One row per company (tenant). org_id is the organization ID from Better Auth
-- (step 4), so the company a user signs in to is the company whose rows they
-- see. The name is kept here only to make the data readable.
CREATE TABLE companies (
  org_id text PRIMARY KEY CHECK (org_id <> ''),
  name   text NOT NULL CHECK (name <> '')
);

CREATE TABLE customers (
  org_id      text    NOT NULL REFERENCES companies (org_id),
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (name <> ''),
  -- Stored in lower case only, so "A.Khan@" and "a.khan@" can't become two customers.
  email       text    NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND email = lower(email)),
  city        text    NOT NULL CHECK (city <> ''),
  PRIMARY KEY (org_id, customer_id),
  -- Within one company, an email belongs to one customer. The same email may
  -- appear in another company: each company's customers are its own.
  UNIQUE (org_id, email)
);

CREATE TABLE categories (
  org_id      text    NOT NULL REFERENCES companies (org_id),
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (name <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text          NOT NULL,
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  name        text          NOT NULL CHECK (name <> ''),
  category_id integer       NOT NULL,
  -- The catalog price today. What a customer paid is on sale_lines.
  list_price  numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE sales (
  org_id      text    NOT NULL,
  sale_id     integer GENERATED ALWAYS AS IDENTITY,
  -- The order number printed on the receipt, unique within a company.
  order_ref   text    NOT NULL CHECK (order_ref <> ''),
  sale_date   date    NOT NULL,
  customer_id integer NOT NULL,
  PRIMARY KEY (org_id, sale_id),
  UNIQUE (org_id, order_ref),
  -- No ON DELETE: a customer who still has sales cannot be deleted.
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE sale_lines (
  org_id     text          NOT NULL,
  sale_id    integer       NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- The price actually paid for one unit on this sale: a copy kept on purpose.
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, sale_id, line_no),
  -- A line belongs to its sale: deleting the sale deletes its lines.
  FOREIGN KEY (org_id, sale_id) REFERENCES sales (org_id, sale_id) ON DELETE CASCADE,
  -- No ON DELETE: a product that has been sold cannot be deleted.
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Postgres indexes primary keys and UNIQUE columns itself, but not foreign
-- keys. These make "all sales of this customer", "all lines of this product"
-- and "all products in this category" fast, and keep the foreign key checks
-- fast when a row is deleted.
CREATE INDEX customers_by_company   ON customers  (org_id);
CREATE INDEX products_by_category   ON products   (org_id, category_id);
CREATE INDEX sales_by_customer      ON sales      (org_id, customer_id);
CREATE INDEX sales_by_date          ON sales      (org_id, sale_date);
CREATE INDEX sale_lines_by_product  ON sale_lines (org_id, product_id);

COMMENT ON TABLE companies  IS 'One row per company (tenant); org_id is the Better Auth organization ID.';
COMMENT ON TABLE customers  IS 'One row per customer of a company, with their current email and city.';
COMMENT ON TABLE categories IS 'Product categories of a company.';
COMMENT ON TABLE products   IS 'A company''s product catalog, with today''s list price.';
COMMENT ON TABLE sales      IS 'One row per order: when it happened and which customer placed it.';
COMMENT ON TABLE sale_lines IS 'The lines of each order: product, quantity, and the unit price actually paid.';
COMMENT ON COLUMN sale_lines.unit_price IS 'Price paid per unit on this sale. Kept on purpose: it must not change when products.list_price changes.';

-- ---- Copying the data across ------------------------------------------------

-- The demo companies. A real company's row is added when it starts using the
-- server (a seed script comes later).
INSERT INTO companies (org_id, name) VALUES
  ('demo-harbor-supply', 'Harbor Street Supplies'),
  ('demo-cedar-grocers', 'Cedar Lane Grocers');

-- The flat data disagrees with itself, so one rule decides every conflict:
-- THE LATEST SALE WINS. When a customer's email or city, or a product's
-- price or category, differs between sales, take the value from the most
-- recent sale (latest date; on the same date, the later order number and
-- line). NOTES.md explains why.
--
-- A customer is identified by their name within a company (the flat data has
-- no customer number, and their email isn't stable, which is the whole
-- problem). DISTINCT ON keeps the first row of each group, and ORDER BY puts
-- the latest sale first.
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_name)
  org_id, customer_name, lower(customer_email), customer_city
FROM staging.sales_2nf
ORDER BY org_id, customer_name, order_date DESC, order_ref DESC;

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category
FROM staging.sale_lines_2nf;

-- A product's list price and category come from its latest sale line.
INSERT INTO products (org_id, name, category_id, list_price)
SELECT latest.org_id, latest.product_name, c.category_id, latest.unit_price
FROM (
  SELECT DISTINCT ON (l.org_id, l.product_name)
    l.org_id, l.product_name, l.category, l.unit_price
  FROM staging.sale_lines_2nf AS l
  JOIN staging.sales_2nf AS s USING (org_id, order_ref)
  ORDER BY l.org_id, l.product_name, s.order_date DESC, l.order_ref DESC, l.line_no DESC
) AS latest
JOIN categories AS c ON c.org_id = latest.org_id AND c.name = latest.category;

-- Each order, pointing at its customer by key instead of repeating them.
INSERT INTO sales (org_id, order_ref, sale_date, customer_id)
SELECT s.org_id, s.order_ref, s.order_date, cu.customer_id
FROM staging.sales_2nf AS s
JOIN customers AS cu ON cu.org_id = s.org_id AND cu.name = s.customer_name;

-- Each line, pointing at its sale and product by key, with the price that was
-- actually paid (not the list price chosen above).
INSERT INTO sale_lines (org_id, sale_id, line_no, product_id, quantity, unit_price)
SELECT l.org_id, sa.sale_id, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.sale_lines_2nf AS l
JOIN sales    AS sa ON sa.org_id = l.org_id AND sa.order_ref = l.order_ref
JOIN products AS p  ON p.org_id  = l.org_id AND p.name = l.product_name;

-- A last check inside the same transaction: every 2NF line must have arrived.
-- An inner join above would silently drop a line whose product or sale was
-- missing, so count them and stop if any went missing.
DO $$
BEGIN
  IF (SELECT count(*) FROM sale_lines) <> (SELECT count(*) FROM staging.sale_lines_2nf) THEN
    RAISE EXCEPTION 'Some sale lines were not copied into sale_lines.';
  END IF;
END
$$;
