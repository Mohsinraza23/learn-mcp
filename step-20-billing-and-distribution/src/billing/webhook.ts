import { SERVICE, writeAudit } from "../audit";
import { routedTenant } from "../authority";
import { describeError, type Query } from "../db";
import type { TenantDatabase } from "../tenant-router";
import { planOfLookupKey, type PlanId, STRIPE_EVENT_TYPES } from "./plans";
import { companyOfCheckout, completeSession, type CompanyPlan, firstTime, readPlan, savePlan } from "./store";
import { signedByStripe, type StripeEvent, stripeEventSchema } from "./stripe";

// POST /stripe/webhook: the ONLY place a company's plan changes (step 20). Not
// when someone comes back from the payment page, and not when the model says
// the user paid.
//
//   1. the signature, over the exact bytes received;
//   2. which company: from the session recorded when WE created it, through one
//      narrow lookup. Never from the event's metadata or anything a client sent;
//   3. in one transaction for that company: once per event ID, nothing older
//      than what was already applied, then the plan and its audit row.
//
// Nobody is signed in here, so it acts as its own service identity.

const MAX_BODY = 256 * 1024;
export const WEBHOOK_PATH = "/stripe/webhook";

export interface WebhookDeps {
  authDb: D1Database;
  database: TenantDatabase;
  secret: string;
}

export type Applied = "applied" | "duplicate" | "older" | "other_subscription" | "already_ended" | "not_paid" | "unknown_price" | "unknown_company";

const answer = (status: number, text: string) => new Response(text, { status, headers: { "cache-control": "no-store" } });

export async function stripeWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
  if (request.method !== "POST") return answer(405, "POST only.");
  if (!deps.secret?.startsWith("whsec_")) {
    console.error({ event: "stripe_webhook", outcome: "no_signing_secret" });
    return answer(503, "The webhook isn't set up yet.");
  }
  const body = await request.text();
  if (body.length > MAX_BODY) return answer(413, "Too large.");
  if (!(await signedByStripe(body, request.headers.get("stripe-signature"), deps.secret))) {
    console.warn({ event: "stripe_webhook", outcome: "bad_signature" });
    return answer(400, "Bad signature.");
  }

  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return answer(400, "Not JSON.");
  }
  // Another kind of event: fine, and nothing to do.
  if (!(STRIPE_EVENT_TYPES as readonly unknown[]).includes((json as { type?: unknown } | null)?.type)) return answer(200, "Ignored.");
  const parsed = stripeEventSchema.safeParse(json);
  if (!parsed.success) {
    // The paths that didn't fit, never the values. A 200, because the same
    // event would fail the same way each time (a one-off payment, say).
    console.warn({ event: "stripe_webhook", outcome: "unexpected_shape", paths: parsed.error.issues.map((i) => i.path.join(".")).slice(0, 5) });
    return answer(200, "Ignored.");
  }
  const event = parsed.data;
  const line = { event: "stripe_webhook", stripeEvent: event.id, type: event.type };
  if (event.livemode) {
    console.error({ ...line, outcome: "live_mode_refused" });
    return answer(200, "Ignored: test mode only.");
  }

  try {
    const { outcome, orgId } = await handleEvent(event, deps);
    console.log({ ...line, outcome, ...(orgId ? { orgId } : {}) });
    // A subscription we don't know yet: its "completed" event may still be on
    // the way, so have Stripe send this one again, for a day at most.
    if (outcome === "unknown_company" && event.type !== "checkout.session.completed" && Date.now() / 1000 - event.created < 86_400) return answer(409, "Not known yet.");
    return answer(200, "OK");
  } catch (error) {
    // Stripe sends it again later. Nothing was kept, the event ID included.
    console.error({ ...line, outcome: "failed", error: describeError(error) });
    return answer(500, "Try again.");
  }
}

export async function handleEvent(event: StripeEvent, { authDb, database }: Omit<WebhookDeps, "secret">): Promise<{ outcome: Applied; orgId: string | null }> {
  const { id } = event.data.object;
  const isCheckout = event.type === "checkout.session.completed";
  const orgId = await companyOfCheckout(database, isCheckout ? id : null, isCheckout ? null : id);
  if (!orgId) return { outcome: "unknown_company", orgId: null };

  const tenant = await routedTenant(authDb, orgId);
  const outcome = await database.forTenant(
    tenant,
    async (query): Promise<Applied> => {
      // Two events for one company at once: the second waits here, even when
      // the company has no plan row to lock yet.
      await query("SELECT pg_advisory_xact_lock(hashtextextended('billing:' || $1, 0))", [orgId]);
      if (!(await firstTime(query, orgId, event.id))) return "duplicate";
      const next = await planAfter(query, orgId, event, await readPlan(query, orgId));
      if (typeof next === "string") return next;
      await savePlan(query, orgId, next);
      await writeAudit(query, orgId, { actor: SERVICE.stripe, action: "job:plan_change", outcome: "ok", requestId: event.id.slice(0, 200), detail: PLAN_CODES[next.plan] });
      return "applied";
    },
    { write: true },
  );
  return { outcome, orgId };
}

const PLAN_CODES = { free: "plan_free", pro: "plan_pro", team: "plan_team" } as const;

// The company's plan after this event, or why it changes nothing.
async function planAfter(query: Query, orgId: string, event: StripeEvent, current: CompanyPlan): Promise<CompanyPlan | Applied> {
  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") return "not_paid";
    // The plan we recorded for this session, not one the event names.
    const plan = await completeSession(query, orgId, session.id, session.subscription);
    if (!plan) return "unknown_company";
    if (event.created < current.lastEventAt) return "older";
    return { plan, status: "active", customerId: session.customer, subscriptionId: session.subscription, endsAt: null, lastEventAt: event.created };
  }

  const subscription = event.data.object;
  if (subscription.id !== current.subscriptionId) return "other_subscription";
  if (event.created < current.lastEventAt) return "older";
  // Over is over: Stripe's times have whole seconds, so an update made in the
  // same second as the cancellation could otherwise bring the plan back.
  if (current.status === "canceled") return "already_ended";

  const ended = event.type === "customer.subscription.deleted";
  // past_due keeps the plan while Stripe tries the card again; if that fails,
  // the status becomes unpaid or canceled.
  const paying = !ended && ["active", "trialing", "past_due"].includes(subscription.status);
  const plan: PlanId | null = paying ? planOfLookupKey(subscription.items.data[0]?.price.lookup_key) : "free";
  if (!plan) return "unknown_price";
  return {
    plan,
    status: ended ? "canceled" : subscription.status,
    customerId: subscription.customer,
    subscriptionId: subscription.id,
    endsAt: !ended && subscription.cancel_at ? new Date(subscription.cancel_at * 1000).toISOString() : null,
    lastEventAt: event.created,
  };
}
