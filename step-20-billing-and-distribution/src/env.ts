// The only file that reads this Worker's secrets (ARCHITECTURE.md, rule 5).
// Everyone else is handed the one secret they need, so "who can see this key?"
// is answered by looking at who calls these functions.
//
// Functions, not constants: a missing secret should stop the request that needs
// it, with the message its user gives (assertStrongSecret in src/auth/config.ts,
// assertConfirmationKey in src/confirm.ts), and not the whole Worker at startup.
import { env } from "cloudflare:workers";

// Signs sessions and the OAuth flow. For src/auth/config.ts.
export function betterAuthSecret(): string {
  return env.BETTER_AUTH_SECRET;
}

// Creates payment pages at Stripe, in test mode. For src/billing/stripe.ts.
export function stripeSecretKey(): string {
  return env.STRIPE_SECRET_KEY;
}

// Proves that an event came from Stripe. For src/billing/webhook.ts.
export function stripeWebhookSecret(): string {
  return env.STRIPE_WEBHOOK_SECRET;
}

// Seals the confirmations of step 16. For src/confirm.ts.
export function confirmationKey(): string {
  return env.CONFIRMATION_KEY;
}
