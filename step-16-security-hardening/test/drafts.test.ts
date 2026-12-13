import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { neonDatabase } from "../src/db";
import { submitDraft } from "../src/drafts/submit";
import type { TenantContext } from "../src/tenant";
import { dedicatedDatabasesFrom, tenantRouter } from "../src/tenant-router";
import { RATE_LIMIT, userStateFor, type UserStateApi } from "../src/user-state";
import { connectNewUser, mcpRequest } from "./helpers";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// The draft order tools (step 11) through the whole Worker, as Claude or
// ChatGPT would call them, with a real Neon database behind submit_draft.
// Each user's company is a copy of Harbor Street Supplies (customers include
// aisha.khan@example.com; products include Stapler 12.50 and Copy paper A4
// (box) 24.00).

type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- tool results vary by tool

type User = Awaited<ReturnType<typeof connectNewUser>>;
const users: User[] = [];

async function newUser(): Promise<User> {
  const user = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", user.orgId);
  users.push(user);
  return user;
}

afterAll(async () => {
  for (const user of users) await deleteCompanyData(user.orgId);
}, 120_000);

async function call(user: User, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const response = await mcpRequest(user.accessToken, "tools/call", { name, arguments: args });
  expect(response.status, name).toBe(200);
  const message = (await response.json()) as { result?: Result; error?: { message: string } };
  expect(message.error, name).toBeUndefined();
  return message.result as Result;
}

const ordersNumbered = async (orgId: string, orderRef: string) =>
  (await ownerRows<{ n: number }>("SELECT count(*)::int AS n FROM sales WHERE org_id = $1 AND order_ref = $2", [orgId, orderRef]))[0]?.n;

const CUSTOMER = "aisha.khan@example.com";

describe("building and submitting a draft", () => {
  let user: User;
  beforeAll(async () => {
    user = await newUser();
  }, 120_000);

  it("builds a draft over several calls, then submits it as one order and clears it", async () => {
    expect((await call(user, "view_draft")).structuredContent?.draft).toBeNull();
    expect((await call(user, "add_to_draft", { lines: [{ product: "Stapler", quantity: 2 }] })).isError).toBeFalsy();
    expect((await call(user, "add_to_draft", { customer_email: "Aisha.Khan@Example.com" })).isError).toBeFalsy();
    await call(user, "add_to_draft", { order_ref: "DR-1001", lines: [{ product: "Copy paper A4 (box)", quantity: 1 }] });

    const view = await call(user, "view_draft");
    expect(view.structuredContent?.draft).toMatchObject({
      order_ref: "DR-1001",
      customer_email: CUSTOMER,
      lines: [
        { product: "Stapler", quantity: 2 },
        { product: "Copy paper A4 (box)", quantity: 1 },
      ],
      submitting: false,
    });
    expect(view.content[0]?.text).toContain("Ready");

    const submitted = await call(user, "submit_draft");
    expect(submitted.isError, submitted.content[0]?.text).toBeFalsy();
    expect(submitted.structuredContent).toMatchObject({ order_ref: "DR-1001", customer: "Aisha Khan", total: "49.00", already_saved: false });
    expect(await ordersNumbered(user.orgId, "DR-1001")).toBe(1);
    expect((await call(user, "view_draft")).structuredContent?.draft).toBeNull();
  });

  it("says what is missing, and keeps the draft when a product isn't in the catalog", async () => {
    const empty = await call(user, "submit_draft");
    expect(empty.isError).toBe(true);
    expect(empty.content[0]?.text).toContain("add_to_draft");

    await call(user, "add_to_draft", { lines: [{ product: "Flux capacitor", quantity: 1 }] });
    const noCustomer = await call(user, "submit_draft");
    expect(noCustomer.content[0]?.text).toContain("no customer");

    await call(user, "add_to_draft", { customer_email: CUSTOMER });
    const unknown = await call(user, "submit_draft");
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]?.text).toContain("Flux capacitor");
    // The draft was unlocked, so it can be fixed and submitted.
    expect((await call(user, "view_draft")).structuredContent?.draft?.submitting).toBe(false);
    await call(user, "add_to_draft", { lines: [{ product: "Flux capacitor", quantity: 0 }, { product: "Stapler", quantity: 1 }] });
    const fixed = await call(user, "submit_draft");
    expect(fixed.isError, fixed.content[0]?.text).toBeFalsy();
    expect(fixed.structuredContent?.order_ref).toMatch(/^D-[0-9A-F]{12}$/);
  });

  it("refuses an order number another order already uses, and saves nothing", async () => {
    await call(user, "add_to_draft", { order_ref: "DR-1001", customer_email: CUSTOMER, lines: [{ product: "Stapler", quantity: 9 }] });
    const clash = await call(user, "submit_draft");
    expect(clash.isError).toBe(true);
    expect(clash.content[0]?.text).toContain("different order numbered DR-1001");
    expect(await ordersNumbered(user.orgId, "DR-1001")).toBe(1);
    expect((await call(user, "clear_draft")).structuredContent).toEqual({ cleared: true });
    expect((await call(user, "clear_draft")).structuredContent).toEqual({ cleared: false });
  });
});

describe("submit_draft never creates the order twice", () => {
  let user: User;
  beforeAll(async () => {
    user = await newUser();
  }, 120_000);

  it("saves one order when two submits arrive at the same moment", async () => {
    await call(user, "add_to_draft", { order_ref: "DR-2001", customer_email: CUSTOMER, lines: [{ product: "Stapler", quantity: 1 }] });
    const results = await Promise.all([call(user, "submit_draft"), call(user, "submit_draft")]);
    for (const r of results) expect(r.isError, r.content[0]?.text).toBeFalsy();
    expect(results.map((r) => r.structuredContent?.already_saved).sort()).toEqual([false, true]);
    expect(await ordersNumbered(user.orgId, "DR-2001")).toBe(1);
    expect((await call(user, "view_draft")).structuredContent?.draft).toBeNull();
  });

  it("finishes the same order when a submit fails after saving it", async () => {
    await call(user, "add_to_draft", { customer_email: CUSTOMER, lines: [{ product: "Copy paper A4 (box)", quantity: 2 }] });

    // The same pieces the Worker uses for this user, except that clearing
    // the draft fails the first time, right after the order was saved.
    const tenant: TenantContext = { orgId: user.orgId, userId: user.userId, role: "owner", tier: "shared", databaseBinding: null, requestId: "req-test" };
    const database = tenantRouter(neonDatabase(env.HYPERDRIVE.connectionString), dedicatedDatabasesFrom(env));
    const real = userStateFor(env.USER_STATE, tenant);
    let failNext = true;
    const flaky: UserStateApi = {
      ...real,
      finishSubmit: (ref) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error("lost connection to the Durable Object"));
        }
        return real.finishSubmit(ref);
      },
    };

    await expect(submitDraft({ tenant, database, userState: flaky, eventQueue: env.EVENT_QUEUE, ask: () => Promise.resolve(null) })).rejects.toThrow("lost connection");
    const locked = (await call(user, "view_draft")).structuredContent?.draft;
    expect(locked?.submitting).toBe(true);
    const [saved] = await ownerRows<{ order_ref: string }>("SELECT order_ref FROM sales WHERE org_id = $1 AND order_ref LIKE 'D-%'", [user.orgId]);
    expect(saved).toBeDefined();
    const ref = saved?.order_ref ?? "";

    // While locked, the draft can't change, so the retry is the same order.
    expect((await call(user, "add_to_draft", { lines: [{ product: "Stapler", quantity: 1 }] })).isError).toBe(true);

    // The retry, as the model would make it, through the Worker.
    const retry = await call(user, "submit_draft");
    expect(retry.isError, retry.content[0]?.text).toBeFalsy();
    expect(retry.structuredContent).toMatchObject({ order_ref: ref, already_saved: true, total: "48.00" });
    expect(await ordersNumbered(user.orgId, ref)).toBe(1);
    expect((await call(user, "view_draft")).structuredContent?.draft).toBeNull();
  });
});

describe("the per-user write rate limit", () => {
  it(`lets ${RATE_LIMIT.calls} of ${RATE_LIMIT.calls + 5} simultaneous write calls through, then refuses every write tool with a time to retry`, async () => {
    const user = await newUser();
    const results = await Promise.all(
      Array.from({ length: RATE_LIMIT.calls + 5 }, (_, i) => call(user, "add_to_draft", { lines: [{ product: `Item ${i}`, quantity: 1 }] })),
    );
    const refused = results.filter((r) => r.isError);
    expect(results.length - refused.length).toBe(RATE_LIMIT.calls);
    expect(refused).toHaveLength(5);
    for (const r of refused) expect(r.content[0]?.text).toMatch(/Rate limit reached.*Nothing was changed.*Try the same call again in \d+ second\(s\)/s);
    expect((await call(user, "view_draft")).structuredContent?.draft?.lines).toHaveLength(RATE_LIMIT.calls);

    // Every write tool checks the same count; reads still work.
    const order = await call(user, "create_order", { order_ref: "RL-1", customer_email: CUSTOMER, lines: [{ product: "Stapler", quantity: 1 }] });
    expect(order.content[0]?.text).toContain("Rate limit reached");
    expect(await ordersNumbered(user.orgId, "RL-1")).toBe(0);
    const settings = await call(user, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 100 });
    expect(settings.content[0]?.text).toContain("Rate limit reached");
    expect((await call(user, "list_orders", { limit: 1 })).isError).toBeFalsy();
  }, 120_000);
});
