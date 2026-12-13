import { placementFrom, toRole, type Role } from "./tenant";
import type { RoutedTenant } from "./tenant-router";

// Authority at run time (AGENTS.md, "Multi-tenancy"). Background work, a queue
// batch (step 12) or a Workflow step (step 13), runs long after the request
// that started it. By then the user may have been removed from the company or
// demoted, so the role captured when the work began proves nothing. These two
// reads are how background code asks D1, right before a consequential action,
// what is true NOW. Moved here from src/imports/consumer.ts in step 13, so the
// queue consumer and the report Workflow use the same check.

// The user's role in the company right now, or null if they are no longer a
// member. The same membership table every MCP request reads (src/tenant.ts).
export async function currentRole(authDb: D1Database, who: { orgId: string; userId: string }): Promise<Role | null> {
  const row = await authDb
    .prepare('SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2 LIMIT 1')
    .bind(who.userId, who.orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

// Where the company's data lives, from D1's tenants registry (shared tier if
// it has no row), read even when the user was removed, so a refusal can still
// be recorded on the right database.
export async function routedTenant(authDb: D1Database, orgId: string): Promise<RoutedTenant> {
  const row = await authDb
    .prepare('SELECT "tier", "database_binding" FROM "tenants" WHERE "org_id" = ?1')
    .bind(orgId)
    .first<{ tier: string | null; database_binding: string | null }>();
  const { tier, databaseBinding } = placementFrom(row ?? { tier: null, database_binding: null });
  return { orgId, tier, databaseBinding };
}
