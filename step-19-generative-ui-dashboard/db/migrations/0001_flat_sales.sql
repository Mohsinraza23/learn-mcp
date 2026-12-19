-- 0001: the sales history as it arrives, a flat spreadsheet export.
--
-- One row per order line, and every row repeats everything about the company,
-- the customer and the product. This table is deliberately NOT normalized: the
-- next migrations take it through 1NF, 2NF and 3NF, and this table stays as
-- the "before" picture that compare_designs shows the model.
--
-- It lives in its own schema, staging, so it is never confused with the real
-- tables that come later.

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  -- The spreadsheet's row number. NOTES.md points at rows by this number.
  row_no         integer PRIMARY KEY,
  -- The company (tenant) whose sale this is: a Better Auth organization ID.
  org_id         text    NOT NULL,
  order_ref      text    NOT NULL,
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL,
  -- These four are text, not numbers, because the export sometimes puts
  -- several values in one cell ("Copy paper A4 (box); Stapler"), and a
  -- numeric column couldn't hold "24.00; 12.50". That is the first thing 1NF
  -- fixes.
  product_name   text    NOT NULL,
  category       text    NOT NULL,
  unit_price     text    NOT NULL,
  quantity       text    NOT NULL
);

COMMENT ON TABLE staging.flat_sales IS
  'Sales history as exported from a spreadsheet: one row per order line, repeating customer and product details. Not normalized on purpose; see db/migrations and NOTES.md.';

-- Two demo companies. Every name, email and organization ID here is made up.
--   demo-harbor-supply  Harbor Street Supplies, office supplies (rows 1 to 11)
--   demo-cedar-grocers  Cedar Lane Grocers, groceries (rows 12 to 21)
--
-- The problems are planted on purpose (NOTES.md explains each one):
--   several values in one cell:  rows 5 and 16
--   a customer's email differs:  rows 1 and 4 (Aisha Khan), 14 and 17 (Usman Tariq)
--   a customer's city differs:   rows 3 and 6 (Bilal Ahmed)
--   a product's price differs:   rows 8 and 10 (Stapler), 14 and 15 (Dish soap 500ml)
--   only sale of a customer, a product or a whole category:
--                                row 7 (Omar Farooq, Desk organizer),
--                                row 18 (Fatima Noor, Green tea, Beverages);
--                                rows 16 and 20 are also a customer's only sale
INSERT INTO staging.flat_sales
  (row_no, org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
VALUES
  -- Harbor Street Supplies
  ( 1, 'demo-harbor-supply', 'HS-1001', '2026-01-08', 'Aisha Khan',  'aisha.khan@example.com',  'Lahore',    'Copy paper A4 (box)',         'Paper',      '24.00', '3'),
  ( 2, 'demo-harbor-supply', 'HS-1001', '2026-01-08', 'Aisha Khan',  'aisha.khan@example.com',  'Lahore',    'Ballpoint pens (pack of 10)', 'Writing',    '3.50',  '5'),
  ( 3, 'demo-harbor-supply', 'HS-1002', '2026-02-14', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Karachi',   'Stapler',                     'Desk tools', '12.50', '1'),
  ( 4, 'demo-harbor-supply', 'HS-1003', '2026-03-03', 'Aisha Khan',  'a.khan@example.com',      'Lahore',    'Copy paper A4 (box)',         'Paper',      '24.00', '2'),
  ( 5, 'demo-harbor-supply', 'HS-1004', '2026-03-20', 'Sara Malik',  'sara.malik@example.com',  'Islamabad', 'Copy paper A4 (box); Stapler; Ballpoint pens (pack of 10)', 'Paper; Desk tools; Writing', '24.00; 12.50; 3.50', '1; 2; 4'),
  ( 6, 'demo-harbor-supply', 'HS-1005', '2026-04-11', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Lahore',    'Ballpoint pens (pack of 10)', 'Writing',    '3.50',  '10'),
  ( 7, 'demo-harbor-supply', 'HS-1006', '2026-05-02', 'Omar Farooq', 'omar.farooq@example.com', 'Multan',    'Desk organizer',              'Desk tools', '18.00', '1'),
  ( 8, 'demo-harbor-supply', 'HS-1007', '2026-06-15', 'Sara Malik',  'sara.malik@example.com',  'Islamabad', 'Stapler',                     'Desk tools', '13.75', '1'),
  ( 9, 'demo-harbor-supply', 'HS-1007', '2026-06-15', 'Sara Malik',  'sara.malik@example.com',  'Islamabad', 'Copy paper A4 (box)',         'Paper',      '24.00', '2'),
  (10, 'demo-harbor-supply', 'HS-1008', '2026-06-16', 'Aisha Khan',  'aisha.khan@example.com',  'Lahore',    'Stapler',                     'Desk tools', '12.50', '1'),
  (11, 'demo-harbor-supply', 'HS-1009', '2026-07-21', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Karachi',   'Copy paper A4 (box)',         'Paper',      '24.00', '5'),
  -- Cedar Lane Grocers
  (12, 'demo-cedar-grocers', 'CL-501',  '2026-01-15', 'Hina Raza',   'hina.raza@example.com',   'Karachi',   'Basmati rice 5kg',            'Rice and grains', '9.80', '2'),
  (13, 'demo-cedar-grocers', 'CL-501',  '2026-01-15', 'Hina Raza',   'hina.raza@example.com',   'Karachi',   'Cooking oil 1L',              'Oils',            '3.20', '3'),
  (14, 'demo-cedar-grocers', 'CL-502',  '2026-02-02', 'Usman Tariq', 'usman.tariq@example.com', 'Lahore',    'Dish soap 500ml',             'Household',       '2.25', '6'),
  (15, 'demo-cedar-grocers', 'CL-503',  '2026-02-03', 'Hina Raza',   'hina.raza@example.com',   'Karachi',   'Dish soap 500ml',             'Household',       '2.40', '2'),
  (16, 'demo-cedar-grocers', 'CL-504',  '2026-03-30', 'Zainab Ali',  'zainab.ali@example.com',  'Peshawar',  'Basmati rice 5kg, Cooking oil 1L', 'Rice and grains, Oils', '9.80, 3.20', '1, 2'),
  (17, 'demo-cedar-grocers', 'CL-505',  '2026-05-18', 'Usman Tariq', 'usman.t@example.com',     'Lahore',    'Basmati rice 5kg',            'Rice and grains', '9.80', '4'),
  (18, 'demo-cedar-grocers', 'CL-506',  '2026-08-05', 'Fatima Noor', 'fatima.noor@example.com', 'Quetta',    'Green tea (100 bags)',        'Beverages',       '5.60', '1'),
  (19, 'demo-cedar-grocers', 'CL-507',  '2026-10-12', 'Hina Raza',   'hina.raza@example.com',   'Karachi',   'Cooking oil 1L',              'Oils',            '3.20', '4'),
  -- The same person as row 1, buying from a different company. Not a problem:
  -- each company's customers are its own, which is why later keys include org_id.
  (20, 'demo-cedar-grocers', 'CL-508',  '2026-11-03', 'Aisha Khan',  'aisha.khan@example.com',  'Lahore',    'Dish soap 500ml',             'Household',       '2.25', '3'),
  (21, 'demo-cedar-grocers', 'CL-509',  '2026-11-20', 'Usman Tariq', 'usman.tariq@example.com', 'Lahore',    'Cooking oil 1L',              'Oils',            '3.20', '2');
