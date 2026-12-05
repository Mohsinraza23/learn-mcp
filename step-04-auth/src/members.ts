import { type Role, toRole } from "./identity";

// One person in a company, as list_company_members shows them.
export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: Role;
  joinedAt: string;
}

// Reads one page of a company's members. Tools get this function, not the
// database, so they can't query anything else, and tests can pass a fake.
export type ListMembers = (
  orgId: string,
  page: { limit: number; offset: number },
) => Promise<{ members: CompanyMember[]; total: number }>;

// The real one, reading Better Auth's member and user tables in D1. The
// company is a parameter the caller fills from the verified Identity.
export function d1ListMembers(db: D1Database): ListMembers {
  return async (orgId, { limit, offset }) => {
    const [rows, count] = await db.batch([
      db
        .prepare(
          `SELECT m."userId" AS userId, u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
           FROM "member" m JOIN "user" u ON u."id" = m."userId"
           WHERE m."organizationId" = ?1
           ORDER BY m."createdAt", m."id"
           LIMIT ?2 OFFSET ?3`,
        )
        .bind(orgId, limit, offset),
      db.prepare('SELECT COUNT(*) AS total FROM "member" WHERE "organizationId" = ?1').bind(orgId),
    ]);
    const members = (rows?.results ?? []) as { userId: string; name: string; email: string; role: string; joinedAt: unknown }[];
    const total = Number((count?.results?.[0] as { total?: number } | undefined)?.total ?? 0);
    return {
      members: members.map((m) => ({ ...m, role: toRole(m.role), joinedAt: String(m.joinedAt) })),
      total,
    };
  };
}
