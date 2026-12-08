-- 0003: second normal form (2NF).
--
-- The rule: in a table whose key has several columns, every other column must
-- depend on the WHOLE key, not on just part of it.
--
-- staging.sale_lines_1nf has the key (org_id, order_ref, line_no). Look at
-- what each column depends on:
--   order_date, customer_name, customer_email, customer_city
--       depend only on (org_id, order_ref): every line of one order has the
--       same date and the same customer. They are about the ORDER, not the line.
--   product_name, category, unit_price, quantity
--       depend on the whole key: each line of an order can differ.
--
-- So the order-level facts move to a table keyed by (org_id, order_ref), where
-- each order's date and customer are stored once instead of once per line.
-- The lines keep a foreign key to their order.

CREATE TABLE staging.sales_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.sale_lines_2nf (
  org_id       text          NOT NULL,
  order_ref    text          NOT NULL,
  line_no      integer       NOT NULL CHECK (line_no > 0),
  product_name text          NOT NULL,
  category     text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no),
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.sales_2nf (org_id, order_ref)
);

-- One row per order. DISTINCT works only because every line of an order
-- agrees on the date and the customer. If two lines of one order disagreed,
-- DISTINCT would return two rows for that order, the primary key would refuse
-- the second, and this migration would stop: the data would need a human
-- decision, not a guess.
INSERT INTO staging.sales_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sale_lines_1nf;

INSERT INTO staging.sale_lines_2nf (org_id, order_ref, line_no, product_name, category, unit_price, quantity)
SELECT org_id, order_ref, line_no, product_name, category, unit_price, quantity
FROM staging.sale_lines_1nf;

COMMENT ON TABLE staging.sales_2nf IS
  'Step 2 of normalizing: order-level facts (date, customer) stored once per order (second normal form). Kept to show the walkthrough.';
COMMENT ON TABLE staging.sale_lines_2nf IS
  'Step 2 of normalizing: the lines of each order, without the order-level facts (second normal form). Kept to show the walkthrough.';
