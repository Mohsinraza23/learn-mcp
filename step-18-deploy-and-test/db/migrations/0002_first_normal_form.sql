-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, and every row has a key that tells it
-- apart from all the others.
--
-- staging.flat_sales breaks it in rows 5 and 16, where product_name,
-- category, unit_price and quantity each hold a list ("Copy paper A4 (box);
-- Stapler; Ballpoint pens (pack of 10)"). Here each list is split into one row
-- per item, so every cell holds one value, and the columns get real types:
-- numeric for money and integer for quantities, which a list could never be.
--
-- The key is (org_id, order_ref, line_no): which company, which order, which
-- line of that order. line_no numbers an order's lines 1, 2, 3, ... in the
-- order they appear in the export.
--
-- Nothing else changes yet: customer and product details are still repeated
-- on every line. 2NF and 3NF deal with that.

CREATE TABLE staging.sale_lines_1nf (
  org_id         text          NOT NULL,
  order_ref      text          NOT NULL,
  line_no        integer       NOT NULL CHECK (line_no > 0),
  -- Which spreadsheet row this line came from, so every line can be traced back.
  source_row_no  integer       NOT NULL REFERENCES staging.flat_sales (row_no),
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL CHECK (product_name <> ''),
  category       text          NOT NULL CHECK (category <> ''),
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no)
);

-- A multi-value cell is split on ";" or "," (the two companies used different
-- separators), with any spaces around it. Prices here never contain a comma
-- (no "1,200.00"), which is what makes "," safe to split on in this data.
--
-- Before splitting, make sure the four lists in each row have the same length.
-- If one row had three products but two prices, there would be no right way
-- to pair them up, so the migration stops instead of guessing.
DO $$
DECLARE
  mismatched text;
BEGIN
  SELECT string_agg(row_no::text, ', ' ORDER BY row_no) INTO mismatched
  FROM staging.flat_sales
  WHERE cardinality(regexp_split_to_array(product_name, '\s*[;,]\s*'))
          <> cardinality(regexp_split_to_array(category, '\s*[;,]\s*'))
     OR cardinality(regexp_split_to_array(product_name, '\s*[;,]\s*'))
          <> cardinality(regexp_split_to_array(unit_price, '\s*[;,]\s*'))
     OR cardinality(regexp_split_to_array(product_name, '\s*[;,]\s*'))
          <> cardinality(regexp_split_to_array(quantity, '\s*[;,]\s*'));
  IF mismatched IS NOT NULL THEN
    RAISE EXCEPTION 'Rows % of staging.flat_sales have lists of different lengths, so their items cannot be paired up.', mismatched;
  END IF;
END
$$;

-- unnest() with several arrays walks them side by side: the 1st product with
-- the 1st category, price and quantity, then the 2nd, and so on. A row with
-- no list gives arrays of one item, so it becomes exactly one line.
-- WITH ORDINALITY numbers the items within the cell (part.n), so line_no keeps
-- the export's order.
INSERT INTO staging.sale_lines_1nf
  (org_id, order_ref, line_no, source_row_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT
  f.org_id,
  f.order_ref,
  row_number() OVER (PARTITION BY f.org_id, f.order_ref ORDER BY f.row_no, part.n)::integer,
  f.row_no,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  part.product_name,
  part.category,
  part.unit_price::numeric(10,2),
  part.quantity::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  regexp_split_to_array(f.product_name, '\s*[;,]\s*'),
  regexp_split_to_array(f.category,     '\s*[;,]\s*'),
  regexp_split_to_array(f.unit_price,   '\s*[;,]\s*'),
  regexp_split_to_array(f.quantity,     '\s*[;,]\s*')
) WITH ORDINALITY AS part (product_name, category, unit_price, quantity, n);

COMMENT ON TABLE staging.sale_lines_1nf IS
  'Step 1 of normalizing staging.flat_sales: one value per cell and a key per row (first normal form). Kept to show the walkthrough; the live data is in the public tables.';
