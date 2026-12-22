-- 0001: the connector role, the least-privilege role the Worker connects as
-- (from step 6's migration 0005, without the sales grants).
--
--   * the owner role (neondb_owner) runs migrations and seed scripts only;
--   * stockroom_app is the only role the Worker (through Hyperdrive) uses. Each
--     later migration grants it exactly what the tools need, table by table.
--
-- Why in SQL and not in the Neon console: a role made in the console, the API
-- or the CLI joins neon_superuser, which brings BYPASSRLS, CREATEROLE and read
-- and write access to every table. A role made with CREATE ROLE gets none.
--
-- No password here: migrations are committed to a public fork. A role belongs
-- to the whole branch, so on a branch made from another it already exists with
-- the parent's password: reset it in the Neon console for each new branch
-- (NOTES.md, section 7), so no two environments share one.
--
-- CREATE ROLE's defaults are already the least privilege (NOSUPERUSER,
-- NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS). NOINHERIT: if someone
-- grants it another role later, it doesn't silently gain that role's rights.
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

-- Start from nothing in this database, then let it look inside the schema
-- without creating anything there.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM stockroom_app;
REVOKE ALL ON SCHEMA public FROM stockroom_app;
GRANT USAGE ON SCHEMA public TO stockroom_app;

-- No ALTER DEFAULT PRIVILEGES: a table added later is invisible to the Worker
-- until its migration grants it. A forgotten grant fails loudly; a forgotten
-- revoke would leak quietly.
--
-- A SECURITY DEFINER function would run with the owner's BYPASSRLS, so
-- functions the owner creates are not callable by everyone by default: each
-- must be granted to stockroom_app on purpose. (Set for the whole database,
-- because a per-schema default can only add rights.)
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
