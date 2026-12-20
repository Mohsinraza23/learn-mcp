import { z } from "zod";

// The three plans (step 20), and nothing that does any work: the prices, the
// monthly limits, and the few questions other files ask about them. The
// widget and the scripts import it too, so it imports only Zod.
//
// Why these numbers: NOTES.md, "The plans". In short, every company shares one
// Worker and one Neon compute, so the bill has a ceiling (about $25 a month
// with the compute never asleep), and the limits stop one company from using
// it all up.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export const planSchema = z.enum(PLAN_IDS);
export type PlanId = z.infer<typeof planSchema>;
export type PaidPlan = Exclude<PlanId, "free">;

// What is counted, each per company and calendar month (UTC).
//   tool_calls      every tool call that reaches a tool
//   report_months   months of sales read by sales reports (a year is 12)
//   import_rows     CSV rows queued by bulk_import_orders
export const METERS = ["tool_calls", "report_months", "import_rows"] as const;
export type Meter = (typeof METERS)[number];
export const METER_LABELS: Record<Meter, string> = { tool_calls: "tool calls", report_months: "report months", import_rows: "imported rows" };

interface Plan {
  name: string;
  usdPerMonth: number;
  limits: Record<Meter, number>;
}
export const PLANS: Record<PlanId, Plan> = {
  free: { name: "Free", usdPerMonth: 0, limits: { tool_calls: 300, report_months: 24, import_rows: 200 } },
  pro: { name: "Pro", usdPerMonth: 19, limits: { tool_calls: 3_000, report_months: 240, import_rows: 5_000 } },
  team: { name: "Team", usdPerMonth: 49, limits: { tool_calls: 15_000, report_months: 1_200, import_rows: 50_000 } },
};

// Stripe finds a price by its lookup key, so no price ID is kept in the code
// or the config (scripts/stripe-setup.ts creates them).
export const LOOKUP_KEYS: Record<PaidPlan, string> = { pro: "stockroom_pro_monthly", team: "stockroom_team_monthly" };
// Every request names the version of Stripe's API this code was written for, so
// a change to the account's default version can't change what comes back.
export const STRIPE_VERSION = "2026-12-16.endive";
// The only events the webhook asks for and reads.
export const STRIPE_EVENT_TYPES = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"] as const;
export function planOfLookupKey(key: unknown): PaidPlan | null {
  return key === LOOKUP_KEYS.pro ? "pro" : key === LOOKUP_KEYS.team ? "team" : null;
}

// Whether a company that started work on one plan has since moved to a lower
// one. Work already queued then stops at its next check.
export const isLowerPlan = (now: PlanId, started: PlanId): boolean => PLAN_IDS.indexOf(now) < PLAN_IDS.indexOf(started);

export const PLAN_ENDED_REASON = "This company's plan ended or was lowered after this work started, so it was stopped before it was finished.";

// An action that takes this much of a monthly limit, or more, asks first.
export const LARGE_SHARE_PERCENT = 25;

// "2026-12": the month usage is counted in.
export const periodOf = (now: Date): string => now.toISOString().slice(0, 7);
// The first moment of the next month, when the counts start again.
export const resetsAt = (now: Date): string => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().replace(".000Z", "Z");

export const describePlan = (id: PlanId): string => {
  const { name, usdPerMonth, limits } = PLANS[id];
  return `${name} ($${usdPerMonth} a month): ${METERS.map((m) => `${limits[m].toLocaleString("en-US")} ${METER_LABELS[m]}`).join(", ")} a month`;
};

// ---- get_my_plan's answer, shared with its widget ------------------------------

export const myPlanOutput = z.object({
  plan: planSchema.describe("The company's plan: free, pro or team."),
  plan_name: z.string(),
  usd_per_month: z.number(),
  period: z.string().describe("The month being counted, as YYYY-MM (UTC)."),
  resets_at: z.string().describe("When the counts start again at zero."),
  usage: z.array(
    z.object({
      meter: z.enum(METERS),
      label: z.string(),
      used: z.number().int(),
      limit: z.number().int(),
      left: z.number().int(),
      percent: z.number().int().describe("How much of the limit is used, 0 to 100."),
    }),
  ),
  ends_at: z.string().nullable().describe("When a cancelled plan ends, or null if it isn't cancelled."),
  can_change_plan: z.boolean().describe("True if this user is an owner or admin, who may change the plan."),
  plans_url: z.string().describe("The page where an owner or admin sees and changes the plan. Open it in a browser."),
});
export type MyPlanOutput = z.infer<typeof myPlanOutput>;
