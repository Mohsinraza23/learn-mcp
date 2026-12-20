import type { TenantContext } from "../tenant";
import type { TenantDatabase } from "../tenant-router";
import { LARGE_SHARE_PERCENT, METER_LABELS, METERS, type Meter, periodOf, type PlanId, PLANS, resetsAt } from "./plans";
import { type CompanyPlan, readPlan } from "./store";
import type { UsageApi } from "./usage";

// The plan check in front of every tool (step 20). recoverable() in
// src/errors.ts calls admit() before the tool's own code runs, so a tool can't
// forget it. The plan is read from Neon on each request, never remembered
// between requests: a cancellation counts from the next call.

export interface BillingGate {
  // Counts one tool call. Null: go ahead. Otherwise what to tell the model.
  admit(tool: string): Promise<string | null>;
  plan(): Promise<CompanyPlan>;
  usage(): Promise<Record<Meter, number>>;
  // What an action would take, before it is started. refusal: there isn't
  // room for it. warning: it is a large share, so ask the person first. It is
  // sealed into the confirmation, so it says nothing that changes by the minute.
  quote(meter: Meter, amount: number): Promise<{ refusal: string | null; warning: string | null }>;
  // Takes it for real. Null: taken. Otherwise what to tell the model.
  take(meter: Meter, amount: number): Promise<string | null>;
  giveBack(meter: Meter, amount: number): Promise<void>;
}

// Never counted, so they work when nothing else does: looking at the plan,
// changing it, and taking someone's access away, which must not wait for money.
export const UNCOUNTED = ["get_my_plan", "upgrade_plan", "remove_member"];

export interface GateDeps {
  tenant: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">;
  database: Pick<TenantDatabase, "forTenant">;
  usage: UsageApi;
  // Where an owner or admin changes the plan, or null in a ChatGPT listing,
  // which may neither show plans nor link to a payment (DISTRIBUTION.md).
  plansUrl: string | null;
}

export function billingGate({ tenant, database, usage, plansUrl }: GateDeps): BillingGate {
  let read: Promise<CompanyPlan> | undefined;
  const plan = () => (read ??= database.forTenant(tenant, (query) => readPlan(query, tenant.orgId)));
  const count = async () => {
    const used = await usage.read(periodOf(new Date()));
    return Object.fromEntries(METERS.map((m) => [m, used[m] ?? 0])) as Record<Meter, number>;
  };

  const take = async (meter: Meter, amount: number): Promise<string | null> => {
    const { plan: id } = await plan();
    const limit = PLANS[id].limits[meter];
    const taken = await usage.take(periodOf(new Date()), meter, amount, limit);
    return taken.ok ? null : limitMessage(id, meter, amount, taken.used, plansUrl);
  };

  return {
    plan,
    usage: count,
    take,
    admit: async (tool) => (UNCOUNTED.includes(tool) ? null : take("tool_calls", 1)),
    giveBack: (meter, amount) => usage.giveBack(periodOf(new Date()), meter, amount),
    async quote(meter, amount) {
      const { plan: id } = await plan();
      const limit = PLANS[id].limits[meter];
      const used = (await count())[meter];
      if (used + amount > limit) return { refusal: limitMessage(id, meter, amount, used, plansUrl), warning: null };
      const percent = Math.round((amount / limit) * 100);
      if (amount * 100 < limit * LARGE_SHARE_PERCENT) return { refusal: null, warning: null };
      return { refusal: null, warning: `It uses ${amount} of this company's ${limit} ${METER_LABELS[meter]} for the month (${percent}%).` };
    },
  };
}

// Recoverable: what ran out, that nothing was done, when it works again, and
// who can do something about it sooner.
export function limitMessage(id: PlanId, meter: Meter, amount: number, used: number, plansUrl: string | null, now = new Date()): string {
  const limit = PLANS[id].limits[meter];
  const plan = plansUrl ? ` on the ${PLANS[id].name} plan` : "";
  const need = meter === "tool_calls" ? `All ${limit} ${METER_LABELS[meter]} for this month are used` : `This needs ${amount} ${METER_LABELS[meter]}, and only ${Math.max(0, limit - used)} of this month's ${limit} are left`;
  const sooner = plansUrl
    ? `${id === "team" ? "" : ` To go on sooner, an owner or admin of the company can upgrade at ${plansUrl} (give the user this link to open in their browser; nothing is paid in this chat).`} get_my_plan shows what is used.`
    : "";
  return `Monthly limit reached. ${need}${plan}. Nothing was done. The count starts again at ${resetsAt(now)}. Don't repeat the call before then; tell the user.${sooner}`;
}
