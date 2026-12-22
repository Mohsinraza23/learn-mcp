// The dedicated tenant databases: one entry per enterprise company's own Neon
// database (TENANCY.md, section 2). Two places read this list:
// - the Worker (src/tenant-router.ts) builds a database client for each
//   binding it finds in its environment;
// - the migration script (scripts/migrate.ts --all) migrates the shared
//   database and then each database named here, on the branch it is given.
//
// This file imports nothing, so both the Worker and Node can use it.
//
//   binding   the Hyperdrive binding in cloudflare.config.ts, and the value a company's
//             row in D1's tenants table names (database_binding)
//   database  the Postgres database's name on the branch. On the free plan
//             it is a second database on the same Neon branch; in production
//             it should be the database of the company's own Neon project.
//
// Adding an enterprise company: add an entry here, a Hyperdrive binding of
// the same name in cloudflare.config.ts, create and migrate its database
// (npm run db:tenant-dbs:create:<branch>, then npm run db:migrate:all:<branch>),
// and point its tenants row at the binding (npm run db:set-tier:<branch>).
// Empty: Stockroom Inventory has no enterprise tier (NOTES.md, section 6), so
// every company is on the shared tier and the router never finds a dedicated
// database. A company marked dedicated in D1's tenants table fails closed.
export const TENANT_DATABASES: readonly { binding: string; database: string }[] = [];

export type TenantDatabaseEntry = (typeof TENANT_DATABASES)[number];

// The same patterns D1's tenants table CHECK and the create script enforce:
// a binding name, and a database name safe to put into CREATE DATABASE.
export const BINDING_NAME = /^TENANT_DB_[A-Z0-9_]{1,40}$/;
export const DATABASE_NAME = /^[a-z][a-z0-9_]{0,40}$/;
