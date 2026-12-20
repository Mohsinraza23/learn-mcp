import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "../tenant";
import type { Meter } from "./plans";

// CompanyUsage: one Durable Object per company, named org:<orgId>, that counts
// what the company used this month (step 20).
//
// Why a Durable Object: a limit is only a limit if "is there room?" and "take
// it" are one step. Cloudflare runs one copy of this object per company, and
// take() awaits nothing, so twenty calls at once are answered one after the
// other and the twenty-first unit is never given out. Two reads and a write in
// KV, or a count kept in the Worker, would let some of them past.
//
// It holds only counts: no names, no plan. The plan is in Neon, which Stripe's
// webhook writes, and the caller passes the limit in.
//
// The name comes from the verified tenant context, never from input, so one
// company's calls can't be counted against another's.

export type TakeResult = { ok: boolean; used: number };

export class CompanyUsage extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS usage (period TEXT NOT NULL, meter TEXT NOT NULL, used INTEGER NOT NULL CHECK (used >= 0), PRIMARY KEY (period, meter))");
  }

  // All of the amount, or none of it.
  take(period: string, meter: Meter, amount: number, limit: number): TakeResult {
    if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("The amount must be a whole number above zero.");
    return this.ctx.storage.transactionSync((): TakeResult => {
      const used = this.read(period)[meter] ?? 0;
      if (used + amount > limit) return { ok: false, used };
      this.sql.exec("INSERT INTO usage (period, meter, used) VALUES (?, ?, ?) ON CONFLICT (period, meter) DO UPDATE SET used = excluded.used", period, meter, used + amount);
      // Past months are never asked for again. The newest is always kept.
      this.sql.exec("DELETE FROM usage WHERE period < ?", period);
      return { ok: true, used: used + amount };
    });
  }

  // For work that was counted and then didn't start.
  giveBack(period: string, meter: Meter, amount: number): void {
    this.sql.exec("UPDATE usage SET used = max(0, used - ?) WHERE period = ? AND meter = ?", amount, period, meter);
  }

  read(period: string): Partial<Record<Meter, number>> {
    const rows = this.sql.exec<{ meter: Meter; used: number }>("SELECT meter, used FROM usage WHERE period = ?", period).toArray();
    return Object.fromEntries(rows.map((r) => [r.meter, r.used]));
  }
}

export interface UsageApi {
  take(period: string, meter: Meter, amount: number, limit: number): Promise<TakeResult>;
  giveBack(period: string, meter: Meter, amount: number): Promise<void>;
  read(period: string): Promise<Partial<Record<Meter, number>>>;
}

export function usageOf(namespace: DurableObjectNamespace<CompanyUsage>, tenant: Pick<TenantContext, "orgId" | "userId">): UsageApi {
  const stub = namespace.getByName(tenantObjectName(tenant, "company"));
  return {
    take: (period, meter, amount, limit) => stub.take(period, meter, amount, limit),
    giveBack: (period, meter, amount) => stub.giveBack(period, meter, amount),
    read: (period) => stub.read(period),
  };
}
