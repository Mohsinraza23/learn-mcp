import type { TenantContext } from "../tenant";
import type { TenantDatabase } from "../tenant-router";
import type { PaidPlan } from "./plans";
import { openSessions, readPlan, recordSession } from "./store";
import type { StripeApi } from "./stripe";

// Starting an upgrade, for upgrade_plan and for the /plans page alike. The
// caller has already checked that the user is an owner or admin.

export interface CheckoutDeps {
  tenant: Pick<TenantContext, "orgId" | "userId" | "tier" | "databaseBinding">;
  database: Pick<TenantDatabase, "forTenant">;
  stripe: StripeApi;
  // Where Stripe sends the browser back to.
  plansUrl: string;
}

export type Checkout =
  | { kind: "checkout"; url: string }
  // It pays already: changing or cancelling happens in Stripe's billing portal,
  // never with a second subscription.
  | { kind: "already_paying"; customerId: string }
  // Someone has just paid, and Stripe's event hasn't arrived yet.
  | { kind: "payment_arriving" };

export async function startCheckout({ tenant, database, stripe, plansUrl }: CheckoutDeps, plan: PaidPlan): Promise<Checkout> {
  const { current, open } = await database.forTenant(tenant, async (query) => ({
    current: await readPlan(query, tenant.orgId),
    open: await openSessions(query, tenant.orgId),
  }));
  if (current.customerId && current.status !== "canceled") return { kind: "already_paying", customerId: current.customerId };
  // Close the payment pages opened earlier, so the company can't pay twice.
  for (const sessionId of open) if ((await stripe.closeCheckout(sessionId)) === "paid") return { kind: "payment_arriving" };

  const session = await stripe.createCheckout({ plan, customerId: current.customerId, returnTo: plansUrl });
  // Recorded before anyone can see the link. If this fails, the call fails and
  // the link is never shown.
  await database.forTenant(tenant, (query) => recordSession(query, tenant.orgId, { id: session.id, plan, createdBy: tenant.userId }), { write: true });
  return { kind: "checkout", url: session.url };
}
