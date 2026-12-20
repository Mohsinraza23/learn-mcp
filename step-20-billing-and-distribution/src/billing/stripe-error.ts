// In a file of its own, with no imports, because src/db.ts describes it for the
// log and the scripts run src/db.ts in Node.

// Stripe answered with an error. `details` is for our own log: what Stripe said
// was wrong, without anything that looks like a key, an ID or an email. The
// user never sees it.
export class StripeError extends Error {
  readonly details: Record<string, string>;
  constructor(httpStatus: number, error: StripeErrorBody = {}) {
    super(`Stripe answered ${httpStatus}`);
    this.details = { kind: "StripeError", status: String(httpStatus) };
    for (const field of ["type", "code", "param", "message"] as const) {
      const value = error[field];
      if (typeof value === "string") this.details[field] = withoutSecrets(value).slice(0, 300);
    }
  }
}
export type StripeErrorBody = { type?: unknown; code?: unknown; param?: unknown; message?: unknown };
const withoutSecrets = (text: string) => text.replace(/\b(?:(?:sk|rk|pk)_(?:test|live)|whsec|cus|sub|cs_test|cs_live|acct|req)_[\w*]+/g, "[hidden]").replace(/\S+@\S+/g, "[hidden]");
