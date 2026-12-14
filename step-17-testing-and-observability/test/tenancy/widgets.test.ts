import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newClient } from "../../src/db";
import { ownerRows } from "../owner";
import { call, type Company, DIRECTIONS, expectNothingOf, setUpCompanies, tearDownCompanies } from "./companies";

// The widgets' callbacks, across the company line (step 9).
//
// A widget calls tools back through the host (callServerTool), and the host
// sends each call to /mcp on the user's own connection. So here each callback
// is sent exactly that way: a tools/call with the user's bearer token, with
// the arguments the widget would send. Every one must be answered for the
// caller's own company only, resolved again from the token, whatever the
// widget sends. Each check has a positive control, so a call that sees
// nothing at all can't pass.

const companies: Partial<Record<"a" | "b", Company>> = {};
const get = (key: "a" | "b"): Company => {
  const company = companies[key];
  if (!company) throw new Error("setUpCompanies did not run");
  return company;
};

beforeAll(async () => {
  Object.assign(companies, await setUpCompanies());
}, 180_000);

afterAll(async () => {
  await tearDownCompanies(companies.a, companies.b);
}, 120_000);

const LONG = 120_000;

describe.each(DIRECTIONS)("%s", (_name, selfKey, otherKey) => {
  const self = () => get(selfKey);
  const other = () => get(otherKey);

  it("open_order_form lists only the caller's own customers and products", async () => {
    const result = await call(self().user.accessToken, "open_order_form");
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const options = result.structuredContent as { customers: { email: string }[]; products: { name: string }[] };
    // Positive control: its own customer and product are offered.
    expect(options.customers.map((c) => c.email)).toContain(self().customerEmail);
    expect(options.products.map((p) => p.name)).toContain(self().product);
    expectNothingOf(other(), result, "open_order_form");
  });

  it("the orders table's Show more refuses the other company's cursor", async () => {
    // The other company's own first page, and the cursor it was given.
    const theirs = await call(other().user.accessToken, "list_orders", { limit: 1 });
    const cursor = (theirs.structuredContent as { nextCursor: string | null }).nextCursor;
    expect(cursor, "the other company has more than one order").toBeTruthy();

    // The widget's callback: the same filters, plus that cursor.
    const attempt = await call(self().user.accessToken, "list_orders", { limit: 1, cursor });
    expect(attempt.isError).toBe(true);
    expect(attempt.content[0]?.text).toContain("cursor");
    expectNothingOf(other(), attempt, "list_orders with their cursor", [String(cursor)]);

    // Positive control: its own cursor works, and pages through its own orders.
    const mine = await call(self().user.accessToken, "list_orders", { limit: 1 });
    const myCursor = (mine.structuredContent as { nextCursor: string | null }).nextCursor;
    const next = await call(self().user.accessToken, "list_orders", { limit: 1, cursor: myCursor });
    expect(next.isError, next.content[0]?.text).toBeFalsy();
    expect((next.structuredContent as { orders: unknown[] }).orders).toHaveLength(1);
    expectNothingOf(other(), next, "list_orders with its own cursor");
  }, LONG);

  it("the sales chart's regroup buttons answer for the caller's company only", async () => {
    for (const group_by of ["month", "product", "customer"]) {
      const result = await call(self().user.accessToken, "get_sales_summary", { group_by });
      expect(result.isError, `${group_by}: ${result.content[0]?.text}`).toBeFalsy();
      expect((result.structuredContent as { totals: { orders: number } }).totals.orders, group_by).toBeGreaterThan(0);
      expectNothingOf(other(), result, `get_sales_summary by ${group_by}`);
    }
  }, LONG);

  it("the order form's Create order can't use the other company's customer or product, and saves nothing", async () => {
    const orderRef = `WX-${selfKey}${otherKey}-1`;
    const attempts = [
      { customer_email: other().customerEmail, lines: [{ product: self().product, quantity: 1 }] },
      { customer_email: self().customerEmail, lines: [{ product: other().product, quantity: 1 }] },
    ];
    for (const attempt of attempts) {
      const result = await call(self().user.accessToken, "create_order", { order_ref: orderRef, ...attempt });
      expect(result.isError, JSON.stringify(attempt)).toBe(true);
      expectNothingOf(other(), result, `create_order with ${JSON.stringify(attempt)}`, [attempt.customer_email, ...attempt.lines.map((l) => l.product)]);
    }
    // Nothing was saved anywhere.
    expect(await ownerRows("SELECT 1 FROM sales WHERE order_ref = $1", [orderRef], self().ownerUrl)).toHaveLength(0);
    expect(await ownerRows("SELECT 1 FROM sales WHERE order_ref = $1", [orderRef], other().ownerUrl)).toHaveLength(0);

    // Positive control: its own customer and product make an order, in its
    // own company's database only.
    const ok = await call(self().user.accessToken, "create_order", {
      order_ref: orderRef,
      customer_email: self().customerEmail,
      lines: [{ product: self().product, quantity: 1 }],
    });
    expect(ok.isError, ok.content[0]?.text).toBeFalsy();
    expectNothingOf(other(), ok, "create_order with its own customer and product");
    expect(await ownerRows("SELECT org_id FROM sales WHERE order_ref = $1", [orderRef], self().ownerUrl)).toEqual([{ org_id: self().orgId }]);
    expect(await ownerRows("SELECT 1 FROM sales WHERE order_ref = $1", [orderRef], other().ownerUrl)).toHaveLength(0);
  }, LONG);
});

describe("untrusted text in a widget's data", () => {
  // A customer whose name is page code. The server passes it through as data,
  // unchanged: making it harmless is the widget's job (it renders text as
  // text; widgets/test/untrusted-text.test.tsx checks that).
  const HOSTILE = `<img src=x onerror=alert(1)> "Evil" & Co`;

  // One write as the owner, to plant the hostile customer and remove it again.
  // ownerRows stays read-only on purpose, so this test has its own helper.
  async function ownerWrite(sql: string, values: unknown[], ownerUrl: string): Promise<void> {
    const client = newClient(ownerUrl, "a test write as the owner");
    await client.connect();
    try {
      await client.query(sql, values);
    } finally {
      await client.end();
    }
  }

  it("reaches the order form as plain data, exactly as stored", async () => {
    const company = get("a");
    const email = "hostile.name@example.test";
    await ownerWrite("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Karachi')", [company.orgId, HOSTILE, email], company.ownerUrl);
    try {
      const result = await call(company.user.accessToken, "open_order_form");
      const customers = (result.structuredContent as { customers: { name: string; email: string }[] }).customers;
      expect(customers.find((c) => c.email === email)?.name).toBe(HOSTILE);
    } finally {
      await ownerWrite("DELETE FROM customers WHERE org_id = $1 AND email = $2", [company.orgId, email], company.ownerUrl);
    }
  });
});
