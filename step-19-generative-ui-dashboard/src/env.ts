// The only file that reads this Worker's secrets (ARCHITECTURE.md, rule 5).
// Everyone else is handed the one secret they need, so "who can see this key?"
// is answered by looking at who calls these two functions.
//
// Functions, not constants: a missing secret should stop the request that needs
// it, with the message its user gives (assertStrongSecret in src/auth/config.ts,
// assertConfirmationKey in src/confirm.ts), and not the whole Worker at startup.
import { env } from "cloudflare:workers";

// Signs sessions and the OAuth flow. For src/auth/config.ts.
export function betterAuthSecret(): string {
  return env.BETTER_AUTH_SECRET;
}

// Seals the confirmations of step 16. For src/confirm.ts.
export function confirmationKey(): string {
  return env.CONFIRMATION_KEY;
}
