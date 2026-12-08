import { z } from "zod";
import { tenantKey, type TenantContext } from "./tenant";
import type { TenantDatabase } from "./tenant-router";

// A company's playbook (migration 0011): its sales targets, product terms and
// sign-off steps. Built the same way as the settings store (src/settings.ts):
// - The source of truth is Neon's company_playbooks table, read and written
//   through the tenant router, so row-level security keeps each company to its
//   own row.
// - Workers KV holds a copy for a few minutes under tenantKey(tenant,
//   "playbook"), "org:<orgId>:playbook". The key comes from the verified tenant
//   context only.
// - An update writes Neon first, then deletes the KV copy.
//
// Every item is plain data an admin typed. Nothing here ever treats it as an
// instruction: src/skills/company-playbook.ts shows it quoted.

// The limits update_company_playbook enforces. Migration 0011 has the same
// counts, and its total-length checks are the database's backstop.
export const PLAYBOOK_LIMITS = {
  sales_targets: 5,
  product_terms: 8,
  sign_off_steps: 6,
  itemChars: 200,
} as const;

export const PLAYBOOK_LISTS = ["sales_targets", "product_terms", "sign_off_steps"] as const;
export type PlaybookList = (typeof PLAYBOOK_LISTS)[number];

export const companyPlaybookSchema = z.object({
  sales_targets: z.array(z.string()).describe("The company's sales targets, one per item."),
  product_terms: z.array(z.string()).describe("Terms that apply to its products, one per item."),
  sign_off_steps: z.array(z.string()).describe("Who must approve what, one step per item."),
  updated_at: z.string().describe("When the playbook was last changed (ISO 8601)."),
});
export type CompanyPlaybook = z.infer<typeof companyPlaybookSchema>;

export type PlaybookChanges = Partial<Record<PlaybookList, string[]>>;

export interface PlaybookStore {
  // The caller's company's playbook, or null if no admin has saved one.
  get(tenant: TenantContext): Promise<CompanyPlaybook | null>;
  // Replaces the lists given, keeps the others (empty the first time). The
  // tool checks the caller is an admin, and the items, before calling this.
  save(tenant: TenantContext, changes: PlaybookChanges): Promise<{ playbook: CompanyPlaybook; created: boolean }>;
}

// How long a cached copy lives. As with the settings, KV's edge caches may
// serve the old copy for up to 60 seconds after the delete elsewhere.
export const PLAYBOOK_TTL_SECONDS = 300;

type Row = { sales_targets: string[]; product_terms: string[]; sign_off_steps: string[]; updated_at: Date | string };

// org_id = $1 as well as the policy, as everywhere else.
const SELECT_SQL = `SELECT sales_targets, product_terms, sign_off_steps, updated_at
  FROM company_playbooks WHERE org_id = $1`;

const UPSERT_SQL = `INSERT INTO company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by, updated_at)
  VALUES ($1, $2, $3, $4, $5, clock_timestamp())
  ON CONFLICT (org_id) DO UPDATE SET
    sales_targets = EXCLUDED.sales_targets,
    product_terms = EXCLUDED.product_terms,
    sign_off_steps = EXCLUDED.sign_off_steps,
    updated_by = EXCLUDED.updated_by,
    updated_at = EXCLUDED.updated_at
  RETURNING sales_targets, product_terms, sign_off_steps, updated_at`;

function toPlaybook(row: Row): CompanyPlaybook {
  return {
    sales_targets: [...row.sales_targets],
    product_terms: [...row.product_terms],
    sign_off_steps: [...row.sign_off_steps],
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function playbookKey(tenant: Pick<TenantContext, "orgId">): string {
  return tenantKey(tenant, "playbook");
}

export function playbookStore(database: TenantDatabase, cache: KVNamespace): PlaybookStore {
  return {
    async get(tenant) {
      const key = playbookKey(tenant);
      const cached = companyPlaybookSchema.safeParse(parseJson(await cache.get(key)));
      if (cached.success) return cached.data;

      const [row] = await database.forTenant(tenant, (query) => query<Row>(SELECT_SQL, [tenant.orgId]));
      // "No playbook" isn't cached, so the first save shows at once.
      if (!row) return null;
      const playbook = toPlaybook(row);
      await cache.put(key, JSON.stringify(playbook), { expirationTtl: PLAYBOOK_TTL_SECONDS });
      return playbook;
    },

    async save(tenant, changes) {
      const result = await database.forTenant(
        tenant,
        async (query) => {
          // Lock the row (if any), so two admins changing different lists at
          // once can't undo each other.
          const [current] = await query<Row>(`${SELECT_SQL} FOR UPDATE`, [tenant.orgId]);
          const merged = {
            sales_targets: changes.sales_targets ?? current?.sales_targets ?? [],
            product_terms: changes.product_terms ?? current?.product_terms ?? [],
            sign_off_steps: changes.sign_off_steps ?? current?.sign_off_steps ?? [],
          };
          const [saved] = await query<Row>(UPSERT_SQL, [
            tenant.orgId,
            merged.sales_targets,
            merged.product_terms,
            merged.sign_off_steps,
            tenant.userId,
          ]);
          if (!saved) throw new Error("The playbook upsert returned no row.");
          return { playbook: toPlaybook(saved), created: current === undefined };
        },
        { write: true },
      );
      // Only after the commit. A failed delete fails the call, and a retry
      // writes the same lists again: safe to repeat.
      await cache.delete(playbookKey(tenant));
      return result;
    },
  };
}
