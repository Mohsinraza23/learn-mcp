-- 0006: row-level security. The database itself keeps each company's rows
-- apart, as a second guard behind the org_id = $1 filters in every query
-- (book lessons 19.8 and 19.9), and the gaps it leaves are closed (19.10).
--
-- How it works: every tool call runs in one transaction that first calls
--   set_config('app.tenant_id', <company from the verified token>, true)
-- (src/db.ts, forTenant). Each policy below compares a row's org_id with that
-- setting, so Postgres filters every query to the caller's company, even one
-- whose WHERE clause forgets org_id.

-- ---- 1. The company in every key (19.10) --------------------------------------
--
-- staging.flat_sales was keyed on row_no alone: one numbering shared by every
-- company. Copying a company's spreadsheet then had to look at the highest row
-- number across ALL companies to pick new ones, which row-level security
-- (correctly) no longer allows, and a key shared across companies tells one
-- company something about the others. Now the key is (org_id, row_no), so
-- each company numbers its own rows, and the link from the 1NF table includes
-- the company too.
ALTER TABLE staging.sale_lines_1nf DROP CONSTRAINT sale_lines_1nf_source_row_no_fkey;
ALTER TABLE staging.flat_sales DROP CONSTRAINT flat_sales_pkey;
ALTER TABLE staging.flat_sales ADD PRIMARY KEY (org_id, row_no);
ALTER TABLE staging.sale_lines_1nf
  ADD FOREIGN KEY (org_id, source_row_no) REFERENCES staging.flat_sales (org_id, row_no);

-- ---- 2. Forced row-level security on every business table -------------------
--
-- For each table that has an org_id column:
--   ENABLE  every query now goes through the table's policies. With no policy
--           at all, nobody would see anything (deny by default).
--   FORCE   the policies apply to the table's owner too. Without it, the owner
--           skips them, and a script or a Worker signed in as the owner would
--           see every company. (A role with BYPASSRLS, like Neon's owner
--           role, still skips them: that is why the Worker signs in only as
--           stockroom_app, which has no BYPASSRLS. See test/roles.test.ts.)
--   POLICY  for every command and every role (TO PUBLIC, not only the
--           connector role):
--           USING      which existing rows a query may see, update or delete;
--           WITH CHECK which rows an INSERT or UPDATE may write.
--           current_setting('app.tenant_id', true) returns NULL when no
--           company is set, and org_id = NULL is never true, so a
--           transaction without a company sees nothing and can write nothing
--           (it fails closed).
DO $$
DECLARE
  t regclass;
BEGIN
  FOR t IN
    SELECT c.oid::regclass
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
    WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
    ORDER BY 1
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $p$CREATE POLICY tenant_isolation ON %s
           AS PERMISSIVE FOR ALL TO PUBLIC
           USING      (org_id = current_setting('app.tenant_id', true))
           WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
      t);
  END LOOP;
END
$$;

-- A safety net for the loop above: stop if any business table was missed.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'staging')
      AND c.relname IN ('companies', 'customers', 'categories', 'products', 'sales', 'sale_lines',
                        'flat_sales', 'sale_lines_1nf', 'sales_2nf', 'sale_lines_2nf')
      AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
  ) THEN
    RAISE EXCEPTION 'A business table is missing forced row-level security.';
  END IF;
END
$$;

-- ---- 3. What row-level security doesn't cover (19.10) ------------------------
--
-- TRUNCATE empties a table without looking at any policy. Neither role needs
-- it, so neither may use it: the connector never had it (0005), and the owner
-- (who runs this file, hence CURRENT_USER) gives it up here. An owner can
-- grant it back to itself, so this guards against accidents, not against the
-- owner; test/isolation-gaps.test.ts checks it stays this way.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, CURRENT_USER, stockroom_app;

-- A SECURITY DEFINER function runs with its owner's rights, so the owner's
-- BYPASSRLS would let it read every company. There are none, and functions
-- the owner creates later are not callable by everyone by default: a future
-- function must be granted to stockroom_app on purpose. (This is set for the
-- whole database, because a per-schema default can only add rights, never take
-- away the global "everyone may execute". Views and materialized views have
-- the same problem and are checked by test/isolation-gaps.test.ts.)
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
