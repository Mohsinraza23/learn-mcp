import { type Database, type Limits, neonDatabase, type Query } from "./db";
import { TENANT_DATABASES } from "./tenant-databases";
import type { TenantContext } from "./tenant";

// The tenant router: the one place that turns a tenant context into a database
// connection (TENANCY.md, section 2). The context already says where the
// company's data lives: resolveTenant read its tier from D1's tenants table in
// the same query that checked membership, so the router opens exactly one
// database, the right one, and never asks Neon where to go.
//   shared tier      the shared Hyperdrive config (HYPERDRIVE), with the
//                    company set for one transaction, as in step 6;
//   dedicated tier   the company's own Hyperdrive config (TENANT_DB_*), to its
//                    own Neon database. The company is still set for the
//                    transaction there, and that database has the same forced
//                    row-level security, so a call that ever reached the wrong
//                    database would see zero rows instead of another company's.
//
// Tools never see this choice. They call database.forTenant(tenant, ...) with
// their tenant context, exactly as in step 6, and get a transaction.

// What the router needs from the tenant context.
export type RoutedTenant = Pick<TenantContext, "orgId" | "tier" | "databaseBinding">;

// The database the tools get. A plain neonDatabase() fits it too (tests use
// one), because it needs only the orgId.
export interface TenantDatabase {
  forTenant<T>(tenant: RoutedTenant, work: (query: Query) => Promise<T>, options?: { write?: boolean }): Promise<T>;
}

// A company whose tier names a database this Worker has no binding for. It
// fails the call: the router never falls back to the shared database, where
// the company's data isn't, and where an empty answer would look like "no sales".
export class TenantRoutingError extends Error {}

export function tenantRouter(shared: Database, dedicated: ReadonlyMap<string, Database>): TenantDatabase {
  return {
    forTenant(tenant, work, options) {
      if (tenant.tier === "shared" && tenant.databaseBinding === null) {
        return shared.forTenant(tenant, work, options);
      }
      if (tenant.tier === "dedicated" && tenant.databaseBinding !== null) {
        const database = dedicated.get(tenant.databaseBinding);
        if (database) return database.forTenant(tenant, work, options);
        return Promise.reject(new TenantRoutingError(`No database is connected for binding ${tenant.databaseBinding}.`));
      }
      return Promise.reject(new TenantRoutingError("The tenant's tier and database binding don't match."));
    },
  };
}

// A Hyperdrive binding, as far as the router cares.
type HyperdriveLike = { connectionString: string };
const isHyperdrive = (value: unknown): value is HyperdriveLike =>
  typeof value === "object" && value !== null && typeof (value as { connectionString?: unknown }).connectionString === "string";

// The dedicated databases this Worker can reach: each binding listed in
// src/tenant-databases.ts that its environment actually has. Read for each
// request, because a Hyperdrive connectionString is short-lived.
export function dedicatedDatabasesFrom(env: object, limits: Partial<Limits> = {}): Map<string, Database> {
  const databases = new Map<string, Database>();
  for (const { binding } of TENANT_DATABASES) {
    const hyperdrive = (env as Record<string, unknown>)[binding];
    if (isHyperdrive(hyperdrive)) databases.set(binding, neonDatabase(hyperdrive.connectionString, limits));
  }
  return databases;
}
