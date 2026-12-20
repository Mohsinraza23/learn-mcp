import type { Query } from "../db";
import { TENANT_DATABASES } from "../tenant-databases";
import type { TenantDatabase } from "../tenant-router";
import type { PaidPlan, PlanId } from "./plans";

// Every read and write of the billing tables (migration 0017). All but the
// last function run inside forTenant(), so they see one company's rows only.

export interface CompanyPlan {
  plan: PlanId;
  status: string;
  customerId: string | null;
  subscriptionId: string | null;
  endsAt: string | null;
  lastEventAt: number; // seconds since 1970, as Stripe writes them
}
// A company with no row has never paid.
const FREE: CompanyPlan = { plan: "free", status: "none", customerId: null, subscriptionId: null, endsAt: null, lastEventAt: 0 };

export async function readPlan(query: Query, orgId: string, lock = false): Promise<CompanyPlan> {
  const [row] = await query<{ plan: PlanId; status: string; customer: string; subscription: string; ends_at: string | null; last_event_at: number }>(
    `SELECT plan, status, stripe_customer_id AS customer, stripe_subscription_id AS subscription,
            to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ends_at, extract(epoch FROM last_event_at)::float8 AS last_event_at
       FROM company_plans WHERE org_id = $1${lock ? " FOR UPDATE" : ""}`,
    [orgId],
  );
  return row ? { plan: row.plan, status: row.status, customerId: row.customer, subscriptionId: row.subscription, endsAt: row.ends_at, lastEventAt: row.last_event_at } : FREE;
}

export async function savePlan(query: Query, orgId: string, plan: CompanyPlan): Promise<void> {
  await query(
    `INSERT INTO company_plans (org_id, plan, status, stripe_customer_id, stripe_subscription_id, ends_at, last_event_at)
     VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7))
     ON CONFLICT (org_id) DO UPDATE SET plan = excluded.plan, status = excluded.status, stripe_customer_id = excluded.stripe_customer_id,
       stripe_subscription_id = excluded.stripe_subscription_id, ends_at = excluded.ends_at, last_event_at = excluded.last_event_at, updated_at = now()`,
    [orgId, plan.plan, plan.status, plan.customerId, plan.subscriptionId, plan.endsAt, plan.lastEventAt],
  );
}

export async function recordSession(query: Query, orgId: string, session: { id: string; plan: PaidPlan; createdBy: string }): Promise<void> {
  await query("INSERT INTO checkout_sessions (org_id, session_id, plan, created_by) VALUES ($1, $2, $3, $4)", [orgId, session.id, session.plan, session.createdBy]);
}

// The company's sessions from the last day that nobody paid yet.
export async function openSessions(query: Query, orgId: string): Promise<string[]> {
  const rows = await query<{ session_id: string }>(
    "SELECT session_id FROM checkout_sessions WHERE org_id = $1 AND stripe_subscription_id IS NULL AND created_at > now() - interval '1 day' ORDER BY created_at DESC LIMIT 5",
    [orgId],
  );
  return rows.map((r) => r.session_id);
}

// The plan the session was made for, noting the subscription it started.
export async function completeSession(query: Query, orgId: string, sessionId: string, subscriptionId: string): Promise<PaidPlan | null> {
  const [row] = await query<{ plan: PaidPlan }>("UPDATE checkout_sessions SET stripe_subscription_id = $3 WHERE org_id = $1 AND session_id = $2 RETURNING plan", [orgId, sessionId, subscriptionId]);
  return row?.plan ?? null;
}

// True the first time. A second delivery at the same moment waits for the
// first one's transaction, then finds its row.
export async function firstTime(query: Query, orgId: string, eventId: string): Promise<boolean> {
  const rows = await query("INSERT INTO stripe_events (org_id, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING event_id", [orgId, eventId]);
  return rows.length > 0;
}

// The webhook's narrow lookup (migration 0017): which company is this session,
// or this subscription, for? No company is known yet, so the transaction acts
// for a name no company can have and could read no row of any table; the
// function gives back one company ID. The shared database first, then each
// enterprise company's own.
const NO_COMPANY = "service:stripe-webhook";
export async function companyOfCheckout(database: TenantDatabase, sessionId: string | null, subscriptionId: string | null): Promise<string | null> {
  const places = [{ orgId: NO_COMPANY, tier: "shared" as const, databaseBinding: null }, ...TENANT_DATABASES.map(({ binding }) => ({ orgId: NO_COMPANY, tier: "dedicated" as const, databaseBinding: binding }))];
  for (const place of places) {
    const [row] = await database.forTenant(place, (query) => query<{ org_id: string | null }>("SELECT public.company_of_checkout($1, $2) AS org_id", [sessionId, subscriptionId]));
    if (row?.org_id) return row.org_id;
  }
  return null;
}
