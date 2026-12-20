import { z } from "zod";
import { LOOKUP_KEYS, type PaidPlan, STRIPE_VERSION } from "./plans";
import { StripeError, type StripeErrorBody } from "./stripe-error";

// The few Stripe calls this Worker makes, and the check on the events Stripe
// sends. Plain fetch and Web Crypto, so no Stripe package is needed. The card
// page is Stripe's own: no card number ever reaches this server or the chat.

const API = "https://api.stripe.com/v1";
const TIMEOUT_MS = 10_000;
// Stripe's shortest life for a Checkout page is 30 minutes; a little more, so
// a slow clock doesn't make it refuse.
const CHECKOUT_MINUTES = 35;

// Payments aren't set up (no key yet, or not a test key). Not a fault to retry.
export class StripeNotReadyError extends Error {}

// TEST MODE ONLY. A live key would take real money, so it is refused here.
export function assertTestKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || !/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) throw new StripeNotReadyError("STRIPE_SECRET_KEY is missing or isn't a test-mode key.");
}

export interface StripeApi {
  createCheckout(wanted: { plan: PaidPlan; customerId: string | null; returnTo: string }): Promise<{ id: string; url: string }>;
  // Closes a Checkout page nobody paid. "paid": someone just did, and Stripe's
  // event is on its way, so don't offer to pay again.
  closeCheckout(sessionId: string): Promise<"closed" | "paid">;
  createPortal(wanted: { customerId: string; returnTo: string }): Promise<string>;
}

const urlAt = (host: string) => z.url().refine((u) => new URL(u).host === host, "an unexpected address");
const checkoutSchema = z.object({ id: z.string().startsWith("cs_test_"), url: urlAt("checkout.stripe.com") });

export function stripeApi(key: unknown): StripeApi {
  async function call(method: "GET" | "POST", path: string, params: Record<string, string> = {}, idempotencyKey?: string): Promise<unknown> {
    assertTestKey(key);
    const form = new URLSearchParams(params).toString();
    const response = await fetch(`${API}${path}${method === "GET" && form ? `?${form}` : ""}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "stripe-version": STRIPE_VERSION,
        ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      ...(method === "POST" ? { body: form } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => null)) as { error?: StripeErrorBody } | null;
    if (!response.ok) throw new StripeError(response.status, body?.error);
    return body;
  }

  async function priceOf(plan: PaidPlan): Promise<string> {
    const found = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(await call("GET", "/prices", { "lookup_keys[0]": LOOKUP_KEYS[plan], active: "true", limit: "1" }));
    const price = found.data[0];
    if (!price) throw new StripeNotReadyError("The prices don't exist in Stripe yet: run npm run stripe:setup.");
    return price.id;
  }

  return {
    // No company, user, email or metadata goes to Stripe: which company this
    // session is for is recorded in our own database instead.
    async createCheckout({ plan, customerId, returnTo }) {
      const price = await priceOf(plan);
      const session = await call(
        "POST",
        "/checkout/sessions",
        {
          mode: "subscription",
          "line_items[0][price]": price,
          "line_items[0][quantity]": "1",
          // Cards only, so a payment is settled when the page closes. (Stripe
          // removed the older payment_method_types in version 2026-09-30.)
          "allowed_payment_method_types[0]": "card",
          success_url: `${returnTo}?paid=1`,
          cancel_url: `${returnTo}?paid=0`,
          expires_at: String(Math.floor(Date.now() / 1000) + CHECKOUT_MINUTES * 60),
          ...(customerId ? { customer: customerId } : {}),
        },
        crypto.randomUUID(),
      );
      return checkoutSchema.parse(session);
    },
    async closeCheckout(sessionId) {
      const path = `/checkout/sessions/${encodeURIComponent(sessionId)}`;
      const status = async () => z.object({ status: z.string().nullable() }).parse(await call("GET", path)).status;
      const before = await status();
      if (before === "complete") return "paid";
      if (before === "expired") return "closed";
      try {
        await call("POST", `${path}/expire`);
        return "closed";
      } catch (error) {
        // Paid between the two calls: Stripe then refuses to close it.
        if ((await status()) === "complete") return "paid";
        throw error;
      }
    },
    async createPortal({ customerId, returnTo }) {
      const listed = z
        .object({ data: z.array(z.object({ id: z.string(), metadata: z.record(z.string(), z.string()).nullish() })) })
        .parse(await call("GET", "/billing_portal/configurations", { active: "true", limit: "100" }));
      const configuration = listed.data.find((c) => c.metadata?.app === "learn-mcp-step-20");
      if (!configuration) throw new StripeNotReadyError("The billing portal isn't set up in Stripe yet: run npm run stripe:setup.");
      const session = await call("POST", "/billing_portal/sessions", { customer: customerId, configuration: configuration.id, return_url: returnTo });
      return z.object({ url: urlAt("billing.stripe.com") }).parse(session).url;
    },
  };
}

// ---- Events from Stripe ----------------------------------------------------------

export const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

// Whether Stripe wrote this exact body, in the last five minutes. The header
// holds a time and one or more HMACs of "<time>.<body>" made with the webhook's
// signing secret. crypto.subtle.verify compares them without leaking, by how
// long it takes, how much of a guess was right.
export async function signedByStripe(body: string, header: string | null, secret: string, now = Date.now()): Promise<boolean> {
  const parts = (header ?? "").split(",").map((part) => part.trim().split("=", 2) as [string, string | undefined]);
  const time = parts.find(([name]) => name === "t")?.[1] ?? "";
  if (!/^\d{1,12}$/.test(time) || Math.abs(now / 1000 - Number(time)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = encoder.encode(`${time}.${body}`);
  for (const [name, value] of parts) {
    if (name !== "v1" || value === undefined || !/^[0-9a-f]{64}$/.test(value)) continue;
    const bytes = Uint8Array.from(value.match(/../g) ?? [], (hex) => parseInt(hex, 16));
    if (await crypto.subtle.verify("HMAC", key, bytes, signed)) return true;
  }
  return false;
}

// Only the fields we act on. Anything else an event says, its metadata
// included, is dropped here and can't be used by mistake.
const base = { id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/), created: z.number().int().positive(), livemode: z.boolean() };
const id = z.string().min(1).max(255);
const subscription = z.object({
  id,
  customer: id,
  status: z.string().regex(/^[a-z_]{1,40}$/),
  cancel_at: z.number().int().nullish(),
  items: z.object({ data: z.array(z.object({ price: z.object({ lookup_key: z.string().nullish() }) })) }),
});
export const stripeEventSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("checkout.session.completed"), data: z.object({ object: z.object({ id, customer: id, subscription: id, payment_status: z.string() }) }) }),
  z.object({ ...base, type: z.literal("customer.subscription.updated"), data: z.object({ object: subscription }) }),
  z.object({ ...base, type: z.literal("customer.subscription.deleted"), data: z.object({ object: subscription }) }),
]);
export type StripeEvent = z.infer<typeof stripeEventSchema>;
