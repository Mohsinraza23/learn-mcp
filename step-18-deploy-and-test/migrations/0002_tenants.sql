-- 0002: the tenants registry. Which tier each company is on, and for a company
-- with its own database, which Hyperdrive binding reaches it (TENANCY.md,
-- section 2).
--
-- It lives here in D1, beside Better Auth's "member" table, because the Worker
-- already reads D1 on every request to re-check membership and role. One query
-- (resolveTenant in src/tenant.ts) reads the role and the tier together, so
-- finding a company's database costs no extra connection to Neon, and the
-- tenant router knows which database to open before it opens one.
--
-- A company with no row here is on the shared tier, the default, so a new
-- company needs no row at all. Only an enterprise company gets one:
--   tier              'dedicated'
--   database_binding  the name of its Hyperdrive binding in wrangler.jsonc,
--                     such as TENANT_DB_ENTERPRISE. Never a connection string:
--                     no table holds a password.
--
-- Written only by an operator (npm run db:set-tier:<branch>), never by a tool.
-- Removing a company from D1 removes its row too.

CREATE TABLE "tenants" (
  "org_id"           text NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier"             text NOT NULL CHECK ("tier" IN ('shared', 'dedicated')),
  -- SQLite has no regular expressions, so ^TENANT_DB_[A-Z0-9_]{1,40}$ is
  -- spelled with GLOB (which is case-sensitive): the prefix, then only
  -- capitals, digits and underscores, 11 to 50 characters in all.
  "database_binding" text CHECK (
    "database_binding" GLOB 'TENANT_DB_?*'
    AND "database_binding" NOT GLOB '*[^A-Z0-9_]*'
    AND length("database_binding") BETWEEN 11 AND 50
  ),
  "created_at"       text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- A dedicated company must name its database; a shared one must not.
  CONSTRAINT "tenants_binding_matches_tier" CHECK (("tier" = 'dedicated') = ("database_binding" IS NOT NULL))
);
