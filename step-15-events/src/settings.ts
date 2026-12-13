import { z } from "zod";
import { tenantKey, type TenantContext } from "./tenant";
import type { TenantDatabase } from "./tenant-router";

// A company's settings (TENANCY.md, section 5, row 12).
// - The source of truth is Neon's company_settings table (migration 0007),
//   read and written through the tenant router like every business table, so
//   row-level security keeps each company to its own row.
// - Workers KV holds a copy for a few minutes, under tenantKey(tenant,
//   "settings"), which is "org:<orgId>:settings". The key comes from the
//   verified tenant context only, so two companies can never share an entry.
// - An update writes Neon first, then deletes the KV copy, so the next read
//   fetches the new values.

// How long a cached copy lives. KV's own edge caches may keep serving the
// old copy for up to 60 seconds after the delete in other locations (an
// accepted limit, TENANCY.md section 4).
export const SETTINGS_TTL_SECONDS = 300;

// What get_company_settings returns, and what the cache stores.
export const companySettingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("The company's currency, as an ISO 4217 code such as PKR or USD."),
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("The month the fiscal year starts: 1 is January, 7 is July."),
  sales_threshold: z
    .string()
    .regex(/^\d{1,10}\.\d{2}$/)
    .describe("An order total, in the company's currency, at or above which a sale counts as a large sale, as a decimal string."),
  updated_at: z.string().describe("When the settings were last changed (ISO 8601)."),
});
export type CompanySettings = z.infer<typeof companySettingsSchema>;

export type SettingsChanges = Partial<{
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: number;
}>;

export type UpdateResult =
  | { ok: true; settings: CompanySettings; created: boolean }
  | { ok: false; missing: (keyof SettingsChanges)[] };

export interface SettingsStore {
  // The caller's company's settings, or null if no admin has set them yet.
  get(tenant: TenantContext): Promise<{ settings: CompanySettings | null; fromCache: boolean }>;
  // Changes some or all of them for the caller's company. The tool checks the
  // caller is an admin before calling this.
  update(tenant: TenantContext, changes: SettingsChanges): Promise<UpdateResult>;
}

type Row = { currency: string; fiscal_year_start_month: number; sales_threshold: string; updated_at: Date | string };

// org_id = $1 as well as the policy: the filter says what the query means,
// and row-level security makes sure it can't mean anything else.
const SELECT_SQL = `SELECT currency, fiscal_year_start_month, sales_threshold, updated_at
  FROM company_settings WHERE org_id = $1`;

const UPSERT_SQL = `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by, updated_at)
  VALUES ($1, $2, $3, $4, $5, now())
  ON CONFLICT (org_id) DO UPDATE SET
    currency = EXCLUDED.currency,
    fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
    sales_threshold = EXCLUDED.sales_threshold,
    updated_by = EXCLUDED.updated_by,
    updated_at = EXCLUDED.updated_at
  RETURNING currency, fiscal_year_start_month, sales_threshold, updated_at`;

function toSettings(row: Row): CompanySettings {
  return {
    currency: row.currency,
    fiscal_year_start_month: Number(row.fiscal_year_start_month),
    sales_threshold: String(row.sales_threshold),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

// KV's own "json" read throws on text that isn't JSON; a damaged entry should
// mean "not cached", not a failed call.
function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function settingsKey(tenant: Pick<TenantContext, "orgId">): string {
  return tenantKey(tenant, "settings");
}

export function settingsStore(database: TenantDatabase, cache: KVNamespace): SettingsStore {
  return {
    async get(tenant) {
      const key = settingsKey(tenant);
      // A cached copy is checked before it is trusted: anything that doesn't
      // parse is ignored and replaced from Neon.
      const cached = companySettingsSchema.safeParse(parseJson(await cache.get(key)));
      if (cached.success) return { settings: cached.data, fromCache: true };

      const rows = await database.forTenant(tenant, (query) => query<Row>(SELECT_SQL, [tenant.orgId]));
      const row = rows[0];
      // "Not set up" isn't cached, so the first update shows at once.
      if (!row) return { settings: null, fromCache: false };
      const settings = toSettings(row);
      await cache.put(key, JSON.stringify(settings), { expirationTtl: SETTINGS_TTL_SECONDS });
      return { settings, fromCache: false };
    },

    async update(tenant, changes) {
      const result = await database.forTenant(
        tenant,
        async (query): Promise<UpdateResult> => {
          // Lock the company's row (if any) for this transaction, so two
          // admins changing different fields at once can't undo each other.
          const [current] = await query<Row>(`${SELECT_SQL} FOR UPDATE`, [tenant.orgId]);
          const merged = {
            currency: changes.currency ?? current?.currency,
            fiscal_year_start_month: changes.fiscal_year_start_month ?? current?.fiscal_year_start_month,
            sales_threshold: changes.sales_threshold ?? current?.sales_threshold,
          };
          const missing = (Object.keys(merged) as (keyof SettingsChanges)[]).filter((field) => merged[field] === undefined);
          if (missing.length > 0) return { ok: false, missing };
          const [saved] = await query<Row>(UPSERT_SQL, [
            tenant.orgId,
            merged.currency,
            merged.fiscal_year_start_month,
            merged.sales_threshold,
            tenant.userId,
          ]);
          if (!saved) throw new Error("The settings upsert returned no row.");
          return { ok: true, settings: toSettings(saved), created: current === undefined };
        },
        { write: true },
      );
      // Only after the write has committed. If this delete fails, the tool
      // reports a server problem, and a retry writes the same values again and
      // deletes the key: safe to repeat.
      if (result.ok) await cache.delete(settingsKey(tenant));
      return result;
    },
  };
}
