// Creates what step 20 needs in YOUR Stripe account, in test mode. You run it in
// your own terminal and paste your test secret key at its prompt, so the key is
// in no file, no command line and no chat.
//
//   npm run stripe:setup
//
// It makes, or finds if they are there already (running it twice is safe):
//   - a product and a monthly price for each paid plan (src/billing/plans.ts),
//     found again by the price's lookup key, so no ID is kept anywhere;
//   - the customer portal's settings: change plan, cancel at the period's end;
//   - the webhook endpoint, for the three events the server reads.
//
// It never prints a key or the webhook's signing secret. You copy the signing
// secret from the Stripe Dashboard yourself.
import { createInterface } from "node:readline";
import { ENVIRONMENTS } from "../environments.ts";
import { LOOKUP_KEYS, type PaidPlan, PLANS, STRIPE_EVENT_TYPES, STRIPE_VERSION } from "../src/billing/plans.ts";

const { origin, workerName } = ENVIRONMENTS.production;
const APP = "learn-mcp-step-20";

class SetupError extends Error {}

// Reads one line without showing it.
function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stdout.write(question);
    (prompt as unknown as { _writeToOutput: () => void })._writeToOutput = () => {};
    prompt.question("", (answer) => {
      prompt.close();
      process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

interface StripeObject {
  id: string;
  [field: string]: unknown;
}

async function main(): Promise<void> {
  const key = await askHidden("Paste your Stripe TEST secret key (sk_test_...), then press Enter. It won't be shown: ");
  if (!/^sk_test_[A-Za-z0-9]+$/.test(key)) throw new SetupError("That isn't a test-mode secret key (sk_test_...). Nothing was changed.");

  async function stripe(method: "GET" | "POST", path: string, params: Record<string, string> = {}): Promise<StripeObject & { data: StripeObject[] }> {
    const form = new URLSearchParams(params).toString();
    const response = await fetch(`https://api.stripe.com/v1${path}${method === "GET" && form ? `?${form}` : ""}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "stripe-version": STRIPE_VERSION, ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(method === "POST" ? { body: form } : {}),
    });
    const body = (await response.json()) as StripeObject & { data: StripeObject[]; error?: { code?: string; param?: string; type?: string } };
    // Never Stripe's message: it can quote part of the key.
    if (!response.ok) throw new SetupError(`Stripe refused ${method} ${path} (${response.status}, ${body.error?.code ?? body.error?.type ?? "no code"}${body.error?.param ? `, ${body.error.param}` : ""}).`);
    return body;
  }

  // ---- A product and price for each paid plan
  const sold: { product: string; price: string }[] = [];
  for (const plan of Object.keys(LOOKUP_KEYS) as PaidPlan[]) {
    const { name, usdPerMonth } = PLANS[plan];
    const lookup_key = LOOKUP_KEYS[plan];
    const [found] = (await stripe("GET", "/prices", { "lookup_keys[0]": lookup_key, active: "true", limit: "1" })).data;
    if (found?.unit_amount === usdPerMonth * 100 && found.currency === "usd") {
      console.log(`${name}: found its price, $${usdPerMonth} a month.`);
      sold.push({ product: String(found.product), price: found.id });
      continue;
    }
    // A price's amount can't be changed, so a new one takes over the lookup key.
    const product = found ? String(found.product) : (await stripe("POST", "/products", { name: `Stockroom ${name}`, "metadata[app]": APP })).id;
    const price = await stripe("POST", "/prices", { product, currency: "usd", unit_amount: String(usdPerMonth * 100), "recurring[interval]": "month", lookup_key, transfer_lookup_key: "true" });
    console.log(`${name}: ${found ? "changed" : "created"}, $${usdPerMonth} a month.`);
    sold.push({ product, price: price.id });
  }

  // ---- The customer portal
  const portal: Record<string, string> = {
    "business_profile[headline]": "Stockroom: change or cancel your plan",
    "features[subscription_cancel][enabled]": "true",
    "features[subscription_cancel][mode]": "at_period_end",
    "features[subscription_update][enabled]": "true",
    "features[subscription_update][default_allowed_updates][0]": "price",
    "features[subscription_update][proration_behavior]": "create_prorations",
    "features[payment_method_update][enabled]": "true",
    "features[invoice_history][enabled]": "true",
    "metadata[app]": APP,
  };
  sold.forEach(({ product, price }, i) => {
    portal[`features[subscription_update][products][${i}][product]`] = product;
    portal[`features[subscription_update][products][${i}][prices][0]`] = price;
  });
  const configurations = await stripe("GET", "/billing_portal/configurations", { active: "true", limit: "100" });
  const ours = configurations.data.find((c) => (c.metadata as Record<string, string> | null)?.app === APP);
  await stripe("POST", `/billing_portal/configurations${ours ? `/${ours.id}` : ""}`, portal);
  console.log(`Customer portal: ${ours ? "updated" : "created"}.`);

  // ---- The webhook endpoint
  const url = `${origin}/stripe/webhook`;
  const events = Object.fromEntries(STRIPE_EVENT_TYPES.map((type, i) => [`enabled_events[${i}]`, type]));
  const endpoint = (await stripe("GET", "/webhook_endpoints", { limit: "100" })).data.find((e) => e.url === url);
  if (endpoint) await stripe("POST", `/webhook_endpoints/${endpoint.id}`, { ...events, disabled: "false" });
  else await stripe("POST", "/webhook_endpoints", { url, api_version: STRIPE_VERSION, description: APP, ...events });
  console.log(`Webhook: ${endpoint ? "found" : "created"}, ${url}`);

  console.log(`
Now give the Worker its two keys. Each command asks for the value; paste it there:
  npx cf workers secrets update STRIPE_SECRET_KEY --worker ${workerName}
  npx cf workers secrets update STRIPE_WEBHOOK_SECRET --worker ${workerName}
The second is in the Stripe Dashboard: Developers (or Workbench) > Webhooks > the endpoint above > Signing secret > Reveal.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof SetupError ? error.message : `Failed: ${error instanceof Error ? error.name : "unknown error"}.`);
  process.exitCode = 1;
});
