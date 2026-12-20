import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { limitMessage } from "../src/billing/gate";
import { LOOKUP_KEYS, type Meter, periodOf, type PlanId, PLANS } from "../src/billing/plans";
import { registerBillingTools } from "../src/billing/tools";
import { signedByStripe, stripeApi, StripeNotReadyError } from "../src/billing/stripe";
import { usageOf } from "../src/billing/usage";
import { describeError } from "../src/db";
import { consumeImportBatch } from "../src/imports/consumer";
import { createReport } from "../src/reports/store";
import { checkStarter, readMonthStep } from "../src/reports/workflow";
import { askMcp, BASE, connectNewUser, connectToCompany, mcpRequest, worker } from "./helpers";
import { ownerRows, ownerWrite } from "./owner";
import { copyCompanyData, deleteCompanyData, putOnPlan } from "./seed";
import { type Company, setUpCompanies, tearDownCompanies, workerDatabase } from "./tenancy/companies";

// Step 20's attack tests: the wrong company, the wrong person, repeated and
// late events, races and cancellations. Everything goes through the whole
// Worker; only Stripe is played by this file.

type User = Awaited<ReturnType<typeof connectNewUser>>;
type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any>; requestState?: string; inputRequests?: Record<string, { params: Record<string, any> }> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- results vary by tool

const LONG = 120_000;
const now = () => Math.floor(Date.now() / 1000);

// ---- Stripe, played by this file -------------------------------------------------

// The fields of "create a Checkout Session" we use, from Stripe's reference for
// version 2026-12-16.endive (payment_method_types is gone since 2026-09-30).
const CHECKOUT_FIELDS = new Set(["mode", "line_items", "allowed_payment_method_types", "success_url", "cancel_url", "expires_at", "customer"]);
const stripe = { asked: [] as { method: string; path: string; body: string }[], sessionStatus: "open" };
beforeEach(() => {
  stripe.asked = [];
  stripe.sessionStatus = "open";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.stripe.com") throw new TypeError(`No network in this test: ${url.hostname}`);
    const path = url.pathname.replace("/v1", "");
    stripe.asked.push({ method: init?.method ?? "GET", path, body: String(init?.body ?? url.search) });
    if (path === "/prices") return Response.json({ data: [{ id: "price_test" }] });
    if (path === "/checkout/sessions") {
      // As the real Stripe does at the version we name: an unknown field is refused.
      const unknown = [...new URLSearchParams(String(init?.body)).keys()].map((k) => k.split("[")[0] ?? "").find((k) => !CHECKOUT_FIELDS.has(k));
      if (unknown) return Response.json({ error: { type: "invalid_request_error", code: "parameter_unknown", param: unknown, message: `Received unknown parameter: ${unknown}` } }, { status: 400 });
      const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    }
    if (path.startsWith("/checkout/sessions/")) return Response.json({ status: stripe.sessionStatus });
    if (path === "/billing_portal/configurations") return Response.json({ data: [{ id: "bpc_other", metadata: {} }, { id: "bpc_ours", metadata: { app: "learn-mcp-step-20" } }] });
    if (path === "/billing_portal/sessions") return Response.json({ url: "https://billing.stripe.com/p/session/test" });
    return Response.json({ error: { type: "invalid_request_error" } }, { status: 404 });
  });
});
afterEach(() => vi.restoreAllMocks());

// The signature as Stripe's documentation describes it, written apart from the
// server's own check.
async function sign(body: string, secret = env.STRIPE_WEBHOOK_SECRET, at = now()): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${at}.${body}`)));
  return `t=${at},v1=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
const post = (body: string, signature: string | null) =>
  worker(new Request(`${BASE}/stripe/webhook`, { method: "POST", headers: signature === null ? {} : { "stripe-signature": signature }, body }));
async function deliver(event: object): Promise<number> {
  const body = JSON.stringify(event);
  return (await post(body, await sign(body))).status;
}

const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
const completed = (sessionId: string, subscription: string, extra: object = {}, created = now()) => ({
  id: newId("evt"),
  type: "checkout.session.completed",
  created,
  livemode: false,
  data: { object: { id: sessionId, customer: "cus_test", subscription, payment_status: "paid", ...extra } },
});
const changed = (subscription: string, plan: "pro" | "team", created: number, extra: object = {}) => ({
  id: newId("evt"),
  type: "customer.subscription.updated",
  created,
  livemode: false,
  data: { object: { id: subscription, customer: "cus_test", status: "active", cancel_at: null, items: { data: [{ price: { lookup_key: LOOKUP_KEYS[plan] } }] }, ...extra } },
});
const ended = (subscription: string, created: number) => ({ ...changed(subscription, "pro", created, { status: "canceled" }), id: newId("evt"), type: "customer.subscription.deleted" });

// ---- The companies ----------------------------------------------------------------

const made: string[] = [];
afterAll(async () => {
  for (const orgId of made) await deleteCompanyData(orgId);
}, LONG);

// A company that has never paid.
async function freeCompany(): Promise<User> {
  const owner = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", owner.orgId);
  await ownerWrite("DELETE FROM company_plans WHERE org_id = $1", [owner.orgId]);
  made.push(owner.orgId);
  return owner;
}
async function memberOf(owner: User, role: "admin" | "member"): Promise<User> {
  const person = await connectNewUser();
  await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), owner.orgId, person.userId, role, new Date().toISOString())
    .run();
  return { ...person, orgId: owner.orgId, accessToken: await connectToCompany(person.browser, owner.orgId) };
}

async function call(token: string, name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}): Promise<Result> {
  const response = await askMcp(token, "tools/call", { name, arguments: args, ...extra }, false, {}, capabilities);
  expect(response.status, name).toBe(200);
  return ((await response.json()) as { result: Result }).result;
}
const planOf = async (user: User): Promise<PlanId> => (await call(user.accessToken, "get_my_plan")).structuredContent?.plan;
const usage = (user: { orgId: string; userId: string }) => usageOf(env.COMPANY_USAGE, user);
const used = async (user: User, meter: Meter) => (await usage(user).read(periodOf(new Date())))[meter] ?? 0;
const spend = (user: User, meter: Meter, amount: number) => usage(user).take(periodOf(new Date()), meter, amount, Number.MAX_SAFE_INTEGER);
const sessionsOf = (orgId: string, ownerUrl?: string) =>
  ownerRows<{ session_id: string; plan: string; created_by: string }>("SELECT session_id, plan, created_by FROM checkout_sessions WHERE org_id = $1 ORDER BY created_at DESC", [orgId], ownerUrl);

// Pays for a plan: the owner's tool call, then Stripe's event.
async function pay(owner: User, plan: "pro" | "team" = "pro", created = now()): Promise<string> {
  await call(owner.accessToken, "upgrade_plan", { plan });
  const [session] = await sessionsOf(owner.orgId);
  const subscription = newId("sub");
  expect(await deliver(completed(session?.session_id ?? "", subscription, {}, created))).toBe(200);
  return subscription;
}

// ---- 1. Who may upgrade --------------------------------------------------------------

describe("who may change the plan", () => {
  it("refuses a member, by tool and on the plans page, and makes no payment page", async () => {
    const owner = await freeCompany();
    const member = await memberOf(owner, "member");
    const refused = await call(member.accessToken, "upgrade_plan", { plan: "team" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toMatch(/Forbidden \(403\)/);
    // The page too, signed in and with that company chosen.
    const page = await member.browser.call("/plans/open", { method: "POST", json: { plan: "team" } });
    expect(page.status).toBe(403);
    expect(stripe.asked).toEqual([]);
    expect(await sessionsOf(owner.orgId)).toEqual([]);
    // Positive control: an admin may.
    const admin = await memberOf(owner, "admin");
    expect((await call(admin.accessToken, "upgrade_plan", { plan: "team" })).structuredContent).toMatchObject({ status: "link_ready", current_plan: "free" });
    expect(await sessionsOf(owner.orgId)).toMatchObject([{ plan: "team", created_by: admin.userId }]);
  }, LONG);

  it("takes no company, gives Stripe none, and changes nothing until Stripe's event arrives", async () => {
    const owner = await freeCompany();
    expect((await call(owner.accessToken, "upgrade_plan", { plan: "pro", org_id: "org-other" })).isError).toBe(true);
    const link = await call(owner.accessToken, "upgrade_plan", { plan: "pro" });
    expect(link.structuredContent?.payment_url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const sent = JSON.stringify(stripe.asked);
    for (const secret of [owner.orgId, owner.userId, owner.email, encodeURIComponent(owner.email), "metadata"]) expect(sent).not.toContain(secret);
    expect(await planOf(owner)).toBe("free");

    // The model says it was paid, or the browser comes back from Stripe: nothing.
    expect((await worker(new Request(`${BASE}/plans?paid=1`))).status).toBe(200);
    expect(await planOf(owner)).toBe("free");

    const [session] = await sessionsOf(owner.orgId);
    expect(await deliver(completed(session?.session_id ?? "", newId("sub"), { payment_status: "unpaid" }))).toBe(200);
    expect(await planOf(owner)).toBe("free");
    expect(await deliver(completed(session?.session_id ?? "", newId("sub")))).toBe(200);
    expect(await planOf(owner)).toBe("pro");
  }, LONG);

  it("opens the page through the client where it can (URL mode), once, for the person who asked", async () => {
    const owner = await freeCompany();
    const admin = await memberOf(owner, "admin");
    const urls = { elicitation: { url: {} } };
    const asked = await call(owner.accessToken, "upgrade_plan", { plan: "pro" }, {}, urls);
    expect(asked.inputRequests?.open_page?.params).toMatchObject({ mode: "url", url: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//) });
    const answer = (action: string) => ({ requestState: asked.requestState, inputResponses: { open_page: { action } } });

    for (const [token, args] of [
      [admin.accessToken, { plan: "pro" }],
      [owner.accessToken, { plan: "team" }],
    ] as const) {
      const forged = await call(token, "upgrade_plan", args, answer("accept"), urls);
      expect(forged.isError).toBe(true);
      expect(forged.content[0]?.text).toMatch(/can't be trusted/);
    }
    expect((await call(owner.accessToken, "upgrade_plan", { plan: "pro" }, answer("accept"), urls)).structuredContent).toMatchObject({ status: "page_opened", current_plan: "free" });
    expect((await call(owner.accessToken, "upgrade_plan", { plan: "pro" }, answer("decline"), urls)).isError).toBe(true);
    // One question, one payment page, however often it is answered.
    expect(await sessionsOf(owner.orgId)).toHaveLength(1);
  }, LONG);

  it("never starts a second payment: the old page is closed, and a paying company goes to the billing portal", async () => {
    const owner = await freeCompany();
    await call(owner.accessToken, "upgrade_plan", { plan: "pro" });
    const [first] = await sessionsOf(owner.orgId);
    await call(owner.accessToken, "upgrade_plan", { plan: "team" });
    expect(stripe.asked.map((a) => a.path)).toContain(`/checkout/sessions/${first?.session_id}/expire`);

    // Someone paid, and the event is still on its way.
    stripe.sessionStatus = "complete";
    expect((await call(owner.accessToken, "upgrade_plan", { plan: "pro" })).structuredContent).toMatchObject({ status: "payment_arriving" });
    expect(await sessionsOf(owner.orgId)).toHaveLength(2);

    await putOnPlan(owner.orgId, "pro");
    expect((await call(owner.accessToken, "upgrade_plan", { plan: "team" })).structuredContent).toMatchObject({ status: "already_paying", payment_url: null, plans_url: `${BASE}/plans` });
    await owner.browser.call("/api/auth/organization/set-active", { method: "POST", json: { organizationId: owner.orgId } });
    const page = await owner.browser.call("/plans/open", { method: "POST", json: { plan: "team" } });
    expect(page.data).toEqual({ url: "https://billing.stripe.com/p/session/test" });
    expect(stripe.asked.at(-1)?.body).toContain("configuration=bpc_ours");
    // Another site can't send the signed-in browser there.
    expect((await owner.browser.call("/plans/open", { method: "POST", json: { plan: "team" }, headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await worker(new Request(`${BASE}/plans/open`, { method: "POST", headers: { origin: BASE, "content-type": "application/json" }, body: "{}" }))).status).toBe(401);
  }, LONG);
});

// ---- 2. The right company --------------------------------------------------------------

describe("which company an event is for", () => {
  let a: Company;
  let b: Company;
  beforeAll(async () => {
    ({ a, b } = await setUpCompanies());
    for (const company of [a, b]) await ownerWrite("DELETE FROM company_plans WHERE org_id = $1", [company.orgId], company.ownerUrl);
  }, LONG);
  afterAll(() => tearDownCompanies(a, b), LONG);

  it.each([["shared", "dedicated"], ["dedicated", "shared"]])("a session of the %s company never changes the %s one, even when its metadata names it", async (mine) => {
    const [self, other] = mine === "shared" ? [a, b] : [b, a];
    const before = await planOf(other.user);
    await call(self.user.accessToken, "upgrade_plan", { plan: "team" });
    const [session] = await sessionsOf(self.orgId, self.ownerUrl);
    const named = { metadata: { org_id: other.orgId, orgId: other.orgId, company: other.orgId }, client_reference_id: other.orgId };
    expect(await deliver(completed(session?.session_id ?? "", newId("sub"), named))).toBe(200);
    expect(await planOf(self.user)).toBe("team");
    expect(await planOf(other.user)).toBe(before);
  }, LONG);

  it("a session nobody recorded changes nobody", async () => {
    expect(await deliver(completed("cs_test_unknown", newId("sub"), { metadata: { org_id: a.orgId } }))).toBe(200);
    // A subscription not known yet is asked for again, until its payment arrives.
    expect(await deliver(changed("sub_unknown", "team", now(), { metadata: { org_id: a.orgId } }))).toBe(409);
  });

  it("the lookup gives back a company ID and nothing else, and row-level security hides the rest", async () => {
    const database = workerDatabase();
    const [session] = await sessionsOf(a.orgId);
    const as = { orgId: "service:stripe-webhook", tier: "shared", databaseBinding: null } as const;
    expect(await database.forTenant(as, (query) => query("SELECT public.company_of_checkout($1, NULL) AS found", [session?.session_id]))).toEqual([{ found: a.orgId }]);
    expect(await database.forTenant(as, (query) => query("SELECT public.company_of_checkout(NULL, NULL) AS found"))).toEqual([{ found: null }]);
    for (const table of ["checkout_sessions", "company_plans", "stripe_events"]) expect(await database.forTenant(as, (query) => query(`SELECT * FROM ${table}`)), table).toEqual([]);
    // Nobody else may call it: not PUBLIC, only the Worker's own role.
    const [rights] = await ownerRows<{ acl: string }>("SELECT proacl::text AS acl FROM pg_proc WHERE proname = 'company_of_checkout'");
    expect(rights?.acl).toContain("stockroom_app=X/");
    expect(rights?.acl).not.toMatch(/[{,]=X/);
  });
});

// ---- 3 and 4. Events twice, late or forged ------------------------------------------------

describe("Stripe's events", () => {
  it("count once, even when the same one arrives five times at the same moment", async () => {
    const owner = await freeCompany();
    await call(owner.accessToken, "upgrade_plan", { plan: "pro" });
    const [session] = await sessionsOf(owner.orgId);
    const event = completed(session?.session_id ?? "", newId("sub"));
    expect(await Promise.all(Array.from({ length: 5 }, () => deliver(event)))).toEqual([200, 200, 200, 200, 200]);
    expect(await deliver(event)).toBe(200);
    expect(await planOf(owner)).toBe("pro");
    const rows = await ownerRows("SELECT actor, detail FROM audit_log WHERE org_id = $1 AND action = 'job:plan_change'", [owner.orgId]);
    expect(rows).toEqual([{ actor: "service:stripe-webhook", detail: "plan_pro" }]);
    expect(await ownerRows("SELECT event_id FROM stripe_events WHERE org_id = $1", [owner.orgId])).toEqual([{ event_id: event.id }]);
  }, LONG);

  it("never undo a newer one when they arrive late", async () => {
    const owner = await freeCompany();
    const start = now() - 1000;
    const subscription = await pay(owner, "pro", start);
    expect(await deliver(changed(subscription, "team", start + 20))).toBe(200);
    expect(await planOf(owner)).toBe("team");
    expect(await deliver(changed(subscription, "pro", start + 10))).toBe(200);
    expect(await planOf(owner)).toBe("team");

    // Cancelled at the end of the month: still Team until it ends.
    const endsAt = now() + 86_400;
    await deliver(changed(subscription, "team", start + 30, { cancel_at: endsAt }));
    expect((await call(owner.accessToken, "get_my_plan")).structuredContent).toMatchObject({ plan: "team", ends_at: new Date(endsAt * 1000).toISOString().replace(".000Z", "Z") });
    await deliver(ended(subscription, start + 40));
    expect(await planOf(owner)).toBe("free");
    // Late, and in the very same second: the plan doesn't come back.
    await deliver(changed(subscription, "team", start + 35));
    await deliver(changed(subscription, "team", start + 40));
    expect(await planOf(owner)).toBe("free");
    // Another subscription's event, or a price we don't sell, changes nothing.
    const second = await pay(owner, "pro", start + 50);
    await deliver(ended(subscription, start + 60));
    await deliver(changed(second, "pro", start + 70, { items: { data: [{ price: { lookup_key: "something_else" } }] } }));
    expect(await planOf(owner)).toBe("pro");
    await deliver(changed(second, "pro", start + 80, { status: "unpaid" }));
    expect(await planOf(owner)).toBe("free");
  }, LONG);

  it("are refused unless Stripe signed these exact bytes in the last five minutes, in test mode", async () => {
    const owner = await freeCompany();
    await call(owner.accessToken, "upgrade_plan", { plan: "team" });
    const [session] = await sessionsOf(owner.orgId);
    const event = completed(session?.session_id ?? "", newId("sub"));
    const body = JSON.stringify(event);
    const good = await sign(body);
    expect((await post(body, null)).status).toBe(400);
    expect((await post(body, "t=1,v1=00")).status).toBe(400);
    expect((await post(body, await sign(body, "whsec_someone_else"))).status).toBe(400);
    expect((await post(body, await sign(body, env.STRIPE_WEBHOOK_SECRET, now() - 301))).status).toBe(400);
    expect((await post(body.replace("cus_test", "cus_evil"), good)).status).toBe(400);
    expect((await worker(new Request(`${BASE}/stripe/webhook`))).status).toBe(405);
    expect(await deliver({ ...event, livemode: true })).toBe(200);
    expect(await planOf(owner)).toBe("free");
    // Positive control, with a second signature as when the secret is being changed.
    expect((await post(body, `${good},v1=${"0".repeat(64)}`)).status).toBe(200);
    expect(await planOf(owner)).toBe("team");
    expect(await signedByStripe(body, good, env.STRIPE_WEBHOOK_SECRET, Date.now() + 400_000)).toBe(false);
  }, LONG);
});

// ---- 5. The limits -------------------------------------------------------------------------

describe("the monthly limits", () => {
  it("twenty calls at once can't pass the limit, and the answer says what to do", async () => {
    const owner = await freeCompany();
    const limit = PLANS.free.limits.tool_calls;
    await spend(owner, "tool_calls", limit - 7);
    const results = await Promise.all(Array.from({ length: 20 }, () => call(owner.accessToken, "list_my_companies")));
    expect(results.filter((r) => !r.isError)).toHaveLength(7);
    expect(await used(owner, "tool_calls")).toBe(limit);
    const text = results.find((r) => r.isError)?.content[0]?.text ?? "";
    expect(text).toMatch(/Monthly limit reached.*Nothing was done.*starts again at \d{4}-\d{2}-01T00:00:00Z/);
    expect(text).toContain(`${BASE}/plans`);
    // Looking, upgrading and taking access away still work.
    expect((await call(owner.accessToken, "get_my_plan")).structuredContent).toMatchObject({ plan: "free", can_change_plan: true, usage: [{ meter: "tool_calls", used: limit, left: 0 }, {}, {}] });
    expect((await call(owner.accessToken, "upgrade_plan", { plan: "pro" })).isError).toBeFalsy();
    // Another company isn't affected, and a paid plan goes on from the same count.
    const other = await freeCompany();
    expect((await call(other.accessToken, "list_my_companies")).isError).toBeFalsy();
    await putOnPlan(owner.orgId, "pro");
    expect((await call(owner.accessToken, "list_my_companies")).isError).toBeFalsy();
    expect(await used(owner, "tool_calls")).toBe(limit + 1);
  }, LONG);

  it("asks before a report that takes half the month, counts it when it starts, and refuses the third", async () => {
    const owner = await freeCompany();
    vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as never);
    const asked = await call(owner.accessToken, "start_sales_report", { year: 2026 });
    expect(JSON.stringify(asked)).toContain("12 of this company's 24 report months for the month (50%)");
    expect(await used(owner, "report_months")).toBe(0);

    const started = async (year: number) => ((await (await mcpRequest(owner.accessToken, "tools/call", { name: "start_sales_report", arguments: { year } })).json()) as { result: Result }).result;
    expect((await started(2026)).structuredContent).toMatchObject({ status: "queued" });
    expect(await used(owner, "report_months")).toBe(12);
    // The same year again is the same report: not charged twice.
    expect((await started(2026)).structuredContent).toMatchObject({ already_open: true });
    expect(await used(owner, "report_months")).toBe(12);
    // A start that fails is given back.
    vi.spyOn(env.SALES_REPORT, "create").mockRejectedValueOnce(new Error("down"));
    expect((await started(2025)).isError).toBe(true);
    expect(await used(owner, "report_months")).toBe(12);
    await started(2025);
    const refused = await started(2024);
    expect(refused.content[0]?.text).toMatch(/needs 12 report months, and only 0 of this month's 24 are left/);
    expect(await ownerRows("SELECT 1 FROM sales_reports WHERE org_id = $1 AND year = 2024", [owner.orgId])).toEqual([]);
  }, LONG);

  it("refuses a file larger than the month's rows, and says the share of a large one", async () => {
    const owner = await freeCompany();
    const csv = (rows: number) => `order_ref,sale_date,customer_email,product,quantity\n${Array.from({ length: rows }, (_, i) => `BL-${i},2026-03-01,bilal.ahmed@example.com,Stapler,1`).join("\n")}`;
    expect((await call(owner.accessToken, "bulk_import_orders", { csv: csv(201) })).content[0]?.text).toMatch(/needs 201 imported rows, and only 200/);
    expect(JSON.stringify(await call(owner.accessToken, "bulk_import_orders", { csv: csv(100) }))).toContain("100 of this company's 200 imported rows for the month (50%)");
    expect(await used(owner, "import_rows")).toBe(0);
  }, LONG);

  it("a ChatGPT listing keeps the limits, and shows no plan, price or link", () => {
    for (const meter of ["tool_calls", "report_months"] as const) {
      const text = limitMessage("free", meter, 12, 20, null);
      expect(text).toMatch(/Monthly limit reached/);
      expect(text).not.toMatch(/plan|upgrade|http|\$|pay/i);
    }
    const registerTool = vi.fn();
    registerBillingTools({ registerTool } as never, { payments: null } as never);
    expect(registerTool).not.toHaveBeenCalled();
  });
});

// ---- 6. A cancellation while work is queued -----------------------------------------------------

describe("a plan that ends while work is under way", () => {
  it("stops a queued import before its next batch", async () => {
    const owner = await freeCompany();
    const subscription = await pay(owner, "pro");
    const sent: { body: unknown }[] = [];
    vi.spyOn(env.IMPORT_QUEUE, "sendBatch").mockImplementation(async (messages) => void sent.push(...(messages as { body: unknown }[])) as never);
    const csv = `order_ref,sale_date,customer_email,product,quantity\n${Array.from({ length: 60 }, (_, i) => `PE-${i},2026-03-01,bilal.ahmed@example.com,Stapler,1`).join("\n")}`;
    const started = ((await (await mcpRequest(owner.accessToken, "tools/call", { name: "bulk_import_orders", arguments: { csv } })).json()) as { result: Result }).result;
    expect(sent).toHaveLength(2);
    const consume = (message: { body: unknown } | undefined) =>
      consumeImportBatch([{ id: "m", body: message?.body, attempts: 1, ack: () => {}, retry: () => expect.unreachable("no retry") }], { authDb: env.AUTH_DB, database: workerDatabase(), eventQueue: env.EVENT_QUEUE });

    await consume(sent[0]);
    expect(await deliver(ended(subscription, now() + 5))).toBe(200);
    await consume(sent[1]);
    const status = await call(owner.accessToken, "get_import_status", { import_id: started.structuredContent?.import_id });
    expect(status.structuredContent).toMatchObject({ status: "refused", rows_imported: 50, rows_not_processed: 10, reason: expect.stringMatching(/plan ended or was lowered/) });
    expect(await ownerRows("SELECT detail FROM audit_log WHERE org_id = $1 AND action = 'job:import' AND outcome = 'refused'", [owner.orgId])).toEqual([{ detail: "plan_ended" }]);
  }, LONG);

  it("stops a report, queued or half read, and leaves a free company's alone", async () => {
    const owner = await freeCompany();
    const subscription = await pay(owner, "pro");
    const database = workerDatabase();
    const deps = { authDb: env.AUTH_DB, database };
    const tenant = { orgId: owner.orgId, tier: "shared", databaseBinding: null } as const;
    const report = async (year: number, plan: PlanId) => {
      const reportId = crypto.randomUUID();
      await database.forTenant(tenant, (query) => createReport(query, owner.orgId, { reportId, startedBy: owner.userId, year }), { write: true });
      return { v: 1 as const, envelope: { orgId: owner.orgId, userId: owner.userId, requestId: "req-plan" }, reportId, year, plan };
    };
    const running = await report(2026, "pro");
    const queued = await report(2025, "pro");
    const free = await report(2024, "free");
    expect(await checkStarter(deps, running)).toEqual({ status: "running" });
    expect(await readMonthStep(deps, running, "2026-01")).not.toHaveProperty("refused");

    await deliver(ended(subscription, now() + 5));
    expect(await readMonthStep(deps, running, "2026-02")).toEqual({ refused: expect.stringMatching(/plan ended or was lowered/) });
    expect(await checkStarter(deps, queued)).toMatchObject({ status: "refused" });
    expect(await checkStarter(deps, free)).toEqual({ status: "running" });
    expect(await ownerRows("SELECT year, status FROM sales_reports WHERE org_id = $1 ORDER BY year", [owner.orgId])).toEqual([
      { year: 2024, status: "running" },
      { year: 2025, status: "refused" },
      { year: 2026, status: "refused" },
    ]);
  }, LONG);
});

// ---- Test mode only --------------------------------------------------------------------------------

it("refuses a live key before anything is sent", async () => {
  for (const key of [undefined, "", "not-set-yet", ["sk", "live", "abc"].join("_")]) {
    await expect(stripeApi(key).createCheckout({ plan: "pro", customerId: null, returnTo: BASE })).rejects.toBeInstanceOf(StripeNotReadyError);
  }
  expect(stripe.asked).toEqual([]);
});

it("logs why Stripe refused a request, without keys or IDs, and keeps it out of the error's text", async () => {
  // Put together here, so no scanner takes it for a real key.
  const key = ["sk", "test", "abc123"].join("_");
  vi.mocked(globalThis.fetch).mockResolvedValue(
    Response.json({ error: { type: "invalid_request_error", code: "resource_missing", param: "customer", message: `No such customer: 'cus_abc123' for ${key} and ${["sk", "test"].join("_")}_****abc, a@b.example` } }, { status: 400 }),
  );
  const error = await stripeApi(key).createCheckout({ plan: "pro", customerId: null, returnTo: BASE }).catch((e: unknown) => e);
  expect(describeError(error)).toEqual({ kind: "StripeError", status: "400", type: "invalid_request_error", code: "resource_missing", param: "customer", message: "No such customer: '[hidden]' for [hidden] and [hidden], [hidden]" });
  expect(String(error)).toBe("Error: Stripe answered 400");
});
