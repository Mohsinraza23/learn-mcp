-- 0005: the connector role, the least-privilege role the Worker connects as.
--
-- Until now the Worker signed in as the owner role (neondb_owner), which can
-- change the schema, and on Neon has BYPASSRLS, so it would skip every
-- row-level security policy step 6 adds next. From now on:
--   * the owner role runs migrations and the seed script, and nothing else;
--   * stockroom_app, made here, is the only role the Worker (through
--     Hyperdrive) uses. It can read the business tables and add orders, and
--     nothing more.
--
-- Why in SQL and not in the Neon console: a role made in the console, the API
-- or the CLI joins neon_superuser, which brings BYPASSRLS, CREATEROLE and read
-- and write access to every table. A role made with CREATE ROLE gets none of
-- that. test/roles.test.ts fails if this role ever gains any of it.
--
-- No password here: a migration is committed to a public fork. The role can't
-- sign in until scripts/connector-password.ts gives it a throwaway password and
-- you press "Reset password" for it in the Neon console (see NOTES.md).
--
-- A role belongs to the whole Postgres cluster (one Neon branch), not to one
-- database. The test run's throwaway databases live on the same branch as
-- step-06-dev, so the role may already exist when this file runs: create it
-- only if it is missing, then set its options either way.
--
-- CREATE ROLE's defaults are already the least privilege: NOSUPERUSER,
-- NOCREATEDB, NOCREATEROLE, NOREPLICATION and NOBYPASSRLS. We don't spell
-- them out, because Postgres only lets a role that holds an attribute such as
-- BYPASSRLS or REPLICATION name it at all, even to say NO, and Neon's owner
-- role may not hold them all. NOINHERIT: if someone grants it another role
-- later, it doesn't silently gain that role's privileges.
--
-- Then, whether the role is new or not, stop the migration if it has any
-- power it shouldn't. Failing here is better than a Worker that skips every
-- policy.
DO $$
DECLARE
  r pg_roles%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOINHERIT;
  END IF;

  SELECT * INTO r FROM pg_roles WHERE rolname = 'stockroom_app';
  IF r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication THEN
    RAISE EXCEPTION 'stockroom_app has more power than a connector role may have (superuser, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION). Was it made in the Neon console? Drop it and run the migrations again.';
  END IF;
  IF EXISTS (
    SELECT FROM pg_auth_members AS m JOIN pg_roles AS g ON g.oid = m.roleid
    WHERE m.member = r.oid
  ) THEN
    RAISE EXCEPTION 'stockroom_app is a member of another role (for example neon_superuser). A connector role must belong to no other role.';
  END IF;
END
$$;

-- Start from nothing in this database, so running the file on a database where
-- the role already had grants leaves exactly the grants below.
REVOKE ALL ON ALL TABLES IN SCHEMA public, staging FROM stockroom_app;
REVOKE ALL ON SCHEMA public, staging FROM stockroom_app;

-- It may look inside the two schemas, but not create anything in them.
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- Read every business table the tools read. Not schema_migrations: that is
-- the migration runner's record, and no tool needs it.
GRANT SELECT ON
  public.companies, public.customers, public.categories, public.products,
  public.sales, public.sale_lines,
  staging.flat_sales, staging.sale_lines_1nf, staging.sales_2nf, staging.sale_lines_2nf
TO stockroom_app;

-- Write only what create_order needs: a new order and its lines. No UPDATE,
-- DELETE or TRUNCATE on anything, and no INSERT into the catalog, customers or
-- the staging tables.
GRANT INSERT ON public.sales, public.sale_lines TO stockroom_app;

-- There are deliberately no ALTER DEFAULT PRIVILEGES: a table added by a later
-- migration is invisible to the Worker until that migration grants it. A
-- forgotten grant fails loudly; a forgotten revoke would leak quietly.
