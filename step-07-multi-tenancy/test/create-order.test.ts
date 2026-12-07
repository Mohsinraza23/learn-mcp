import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { neonDatabase, newClient, type Query } from "../src/db";
import { createOrder } from "../src/sales/create-order";
import { todayUtc } from "../src/sales/schema";
import { connectNewUser, mcpRequest } from "./helpers";
import { copyCompanyData, deleteCompanyData } from "./seed";

// create_order, called through the whole Worker as Claude or ChatGPT would,
// signed in as the stockroom_app connector role (the Worker's only role). Each
// signed-up user gets a new company: Alice's holds a copy of Harbor Street
// Supplies (catalog: Copy paper A4 (box) 24.00, Stapler 12.50, Ballpoint pens
// (pack of 10) 3.50, Desk organizer 18.00) and Bob's a copy of Cedar Lane
// Grocers. The checks of what was saved read the database as the owner.

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
type Line = { line_no: number; product: string; quantity: number; unit_price: string; line_total: string };
type Created = { order_ref: string; sale_date: string; customer: string; lines: Line[]; total: string };

let alice: string;
let aliceOrg: string;
let bob: string;
let bobOrg: string;

beforeAll(async () => {
  const [a, b] = [await connectNewUser(), await connectNewUser()];
  [alice, aliceOrg, bob, bobOrg] = [a.accessToken, a.orgId, b.accessToken, b.orgId];
  await copyCompanyData("demo-harbor-supply", aliceOrg);
  await copyCompanyData("demo-cedar-grocers", bobOrg);
}, 120_000);

afterAll(async () => {
  for (const orgId of [aliceOrg, bobOrg]) await deleteCompanyData(orgId);
}, 60_000);

async function call(token: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await mcpRequest(token, "tools/call", { name: "create_order", arguments: args });
  expect(response.status).toBe(200);
  const message = (await response.json()) as { result?: ToolResult; error?: { message: string } };
  expect(message.error).toBeUndefined();
  return message.result as ToolResult;
}

async function create(token: string, args: Record<string, unknown>): Promise<Created> {
  const result = await call(token, args);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent as Created;
}

// Reads as the owner, to check what is really in the database.
async function owner<R extends Record<string, unknown>>(sql: string, values: unknown[]): Promise<R[]> {
  const client = newClient(env.TEST_OWNER_DATABASE_URL, "checking create_order");
  await client.connect();
  try {
    return (await client.query<R>(sql, values)).rows;
  } finally {
    await client.end();
  }
}

// Everything saved for one company: its orders and their lines.
async function saved(orgId: string) {
  const [counts] = await owner<{ orders: number; lines: number }>(
    `SELECT (SELECT count(*) FROM sales WHERE org_id = $1)::int AS orders,
            (SELECT count(*) FROM sale_lines WHERE org_id = $1)::int AS lines`,
    [orgId],
  );
  return counts;
}

async function linesOf(orgId: string, orderRef: string) {
  return owner<{ line_no: number; product: string; quantity: number; unit_price: string }>(
    `SELECT l.line_no, p.name AS product, l.quantity, l.unit_price::text
     FROM sales AS s
     JOIN sale_lines AS l ON l.org_id = s.org_id AND l.sale_id = s.sale_id
     JOIN products AS p ON p.org_id = l.org_id AND p.product_id = l.product_id
     WHERE s.org_id = $1 AND s.order_ref = $2
     ORDER BY l.line_no`,
    [orgId, orderRef],
  );
}

describe("create_order: saving an order", () => {
  it("saves the order and its lines, copying each product's list price", async () => {
    const created = await create(alice, {
      order_ref: "HS-2001",
      sale_date: "2026-12-01",
      // Emails are stored in lower case; the tool lowers what it is given.
      customer_email: " Aisha.Khan@Example.com ",
      lines: [
        { product: "Stapler", quantity: 2 },
        { product: "Copy paper A4 (box)", quantity: 1 },
      ],
    });
    expect(created).toEqual({
      order_ref: "HS-2001",
      sale_date: "2026-12-01",
      customer: "Aisha Khan",
      lines: [
        { line_no: 1, product: "Stapler", quantity: 2, unit_price: "12.50", line_total: "25.00" },
        { line_no: 2, product: "Copy paper A4 (box)", quantity: 1, unit_price: "24.00", line_total: "24.00" },
      ],
      total: "49.00",
    });
    expect(await linesOf(aliceOrg, "HS-2001")).toEqual([
      { line_no: 1, product: "Stapler", quantity: 2, unit_price: "12.50" },
      { line_no: 2, product: "Copy paper A4 (box)", quantity: 1, unit_price: "24.00" },
    ]);

    // The new order is the newest, and the other tools count it.
    const page = await mcpRequest(alice, "tools/call", { name: "list_orders", arguments: { limit: 1 } });
    const listed = ((await page.json()) as { result: { structuredContent: { orders: { order_ref: string; total: string }[]; matching: unknown } } }).result
      .structuredContent;
    expect(listed.orders[0]).toMatchObject({ order_ref: "HS-2001", total: "49.00" });
    expect(listed.matching).toEqual({ orders: 10, revenue: "509.25" });
  });

  it("says what it saved in a short text", async () => {
    const result = await call(alice, { order_ref: "HS-2002", sale_date: "2026-12-02", customer_email: "omar.farooq@example.com", lines: [{ product: "Desk organizer", quantity: 3 }] });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toBe("Created order HS-2002 on 2026-12-02 for Omar Farooq, 1 line(s), total 54.00:\n- 1. Desk organizer: 3 × 18.00 = 54.00");
  });

  it("dates the order today (UTC) when sale_date is left out", async () => {
    const created = await create(alice, { order_ref: "HS-2003", customer_email: "sara.malik@example.com", lines: [{ product: "Stapler", quantity: 1 }] });
    expect(created.sale_date).toBe(todayUtc());
  });

  it("keeps the price paid on the line when the list price changes later", async () => {
    await owner("UPDATE products SET list_price = 15.00 WHERE org_id = $1 AND name = 'Stapler'", [aliceOrg]);
    const later = await create(alice, { order_ref: "HS-2004", sale_date: "2026-12-03", customer_email: "bilal.ahmed@example.com", lines: [{ product: "Stapler", quantity: 1 }] });
    expect(later.lines[0]?.unit_price).toBe("15.00");
    // HS-2001 still has the 12.50 it was sold at.
    expect((await linesOf(aliceOrg, "HS-2001"))[0]?.unit_price).toBe("12.50");
  });
});

describe("create_order: refusals that leave nothing behind", () => {
  it("never creates a second order with the same order_ref, so a repeated call is safe", async () => {
    const before = await saved(aliceOrg);
    const args = { order_ref: "HS-2001", sale_date: "2026-12-01", customer_email: "aisha.khan@example.com", lines: [{ product: "Stapler", quantity: 2 }] };
    const again = await call(alice, args);
    expect(again.isError).toBe(true);
    expect(again.content[0]?.text).toContain("An order numbered HS-2001 already exists in this company, so nothing new was saved.");
    // An order number from the demo data is just as taken.
    expect((await call(alice, { ...args, order_ref: "HS-1001" })).content[0]?.text).toContain("HS-1001 already exists");
    expect(await saved(aliceOrg)).toEqual(before);
    expect(await linesOf(aliceOrg, "HS-2001")).toHaveLength(2);
  });

  it("refuses an unknown customer, and says the same about another company's customer", async () => {
    const before = await saved(aliceOrg);
    const order = (email: string) => ({ order_ref: "HS-2101", customer_email: email, lines: [{ product: "Stapler", quantity: 1 }] });
    const nobody = await call(alice, order("nobody@example.com"));
    // Hina Raza is a customer of Bob's company (Cedar), not Alice's.
    const cedars = await call(alice, order("hina.raza@example.com"));
    expect(nobody.isError).toBe(true);
    expect(cedars.isError).toBe(true);
    expect(nobody.content[0]?.text).toContain("No customer with the email nobody@example.com was found in this company.");
    // Identical apart from the email itself: the answer doesn't reveal that
    // another company has a customer with that email.
    expect(cedars.content[0]?.text.replace("hina.raza@example.com", "X")).toBe(nobody.content[0]?.text.replace("nobody@example.com", "X"));
    expect(await saved(aliceOrg)).toEqual(before);
  });

  it("refuses an unknown product, lists the catalog, and saves none of the other lines", async () => {
    const before = await saved(aliceOrg);
    const result = await call(alice, {
      order_ref: "HS-2102",
      customer_email: "aisha.khan@example.com",
      // The first line is fine; the second is Cedar's product, not Harbor's.
      lines: [
        { product: "Stapler", quantity: 1 },
        { product: "Basmati rice 5kg", quantity: 1 },
      ],
    });
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain('No product named "Basmati rice 5kg" was found in this company\'s catalog.');
    expect(text).toContain("Products in the catalog: Ballpoint pens (pack of 10), Copy paper A4 (box), Desk organizer, Stapler.");
    expect(text).toContain("Nothing was saved.");
    expect(await saved(aliceOrg)).toEqual(before);
  });

  it("matches product names exactly", async () => {
    const result = await call(alice, { order_ref: "HS-2103", customer_email: "aisha.khan@example.com", lines: [{ product: "stapler", quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('No product named "stapler"');
  });
});

describe("create_order: one transaction", () => {
  // These call createOrder directly, on the Worker's own connection (the
  // connector role), with a query function that breaks the line insert. The
  // order header has already been inserted at that point, so they prove the
  // transaction takes it back.
  const database = neonDatabase(env.HYPERDRIVE.connectionString);
  const order = (orderRef: string) => ({
    orderRef,
    saleDate: "2026-12-04",
    customerEmail: "aisha.khan@example.com",
    lines: [
      { product: "Stapler", quantity: 1 },
      { product: "Desk organizer", quantity: 1 },
    ],
  });
  const breakingLines =
    (query: Query, breakIt: (values: unknown[]) => unknown[]): Query =>
    (text, values) =>
      text.includes("INSERT INTO sale_lines") ? query(text, breakIt(values ?? [])) : query(text, values);

  it("leaves no order header behind when a line fails in Postgres", async () => {
    const before = await saved(aliceOrg);
    let headerWasInserted = false;
    const attempt = database.forTenant(
      { orgId: aliceOrg },
      (query) => {
        const watching: Query = (text, values) => {
          if (text.includes("INSERT INTO sales")) headerWasInserted = true;
          return query(text, values);
        };
        // The second line's quantity becomes 0, which Postgres's own CHECK
        // (quantity > 0) refuses: a real failure inside the line insert.
        return createOrder(breakingLines(watching, (values) => [...values.slice(0, 4), [1, 0]]), aliceOrg, order("HS-2201"));
      },
      { write: true },
    );
    // 23514 is check_violation.
    await expect(attempt).rejects.toMatchObject({ code: "23514" });
    expect(headerWasInserted).toBe(true);
    expect(await owner("SELECT 1 FROM sales WHERE org_id = $1 AND order_ref = 'HS-2201'", [aliceOrg])).toEqual([]);
    expect(await saved(aliceOrg)).toEqual(before);
  });

  it("leaves no order header behind when fewer lines are saved than were asked for", async () => {
    const before = await saved(aliceOrg);
    // The second line points at a product ID that doesn't exist, so the
    // insert's join drops it: one line saved instead of two.
    const attempt = database.forTenant(
      { orgId: aliceOrg },
      (query) =>
        createOrder(breakingLines(query, (values) => [values[0], values[1], values[2], [(values[3] as number[])[0], 999_999], values[4]]), aliceOrg, order("HS-2202")),
      { write: true },
    );
    await expect(attempt).rejects.toThrow("Expected 2 order line(s) to be saved, but 1 were.");
    expect(await owner("SELECT 1 FROM sales WHERE org_id = $1 AND order_ref = 'HS-2202'", [aliceOrg])).toEqual([]);
    expect(await saved(aliceOrg)).toEqual(before);
  });
});

describe("create_order: each company's orders are its own", () => {
  it("writes only to the caller's company, and order numbers are unique per company", async () => {
    const bobBefore = await saved(bobOrg);
    const aliceBefore = await saved(aliceOrg);
    // The same order number in both companies is fine.
    await create(bob, { order_ref: "SHARED-1", customer_email: "hina.raza@example.com", lines: [{ product: "Cooking oil 1L", quantity: 2 }] });
    await create(alice, { order_ref: "SHARED-1", customer_email: "aisha.khan@example.com", lines: [{ product: "Stapler", quantity: 1 }] });
    expect(await saved(bobOrg)).toEqual({ orders: bobBefore.orders + 1, lines: bobBefore.lines + 1 });
    expect(await saved(aliceOrg)).toEqual({ orders: aliceBefore.orders + 1, lines: aliceBefore.lines + 1 });
    expect(await linesOf(bobOrg, "SHARED-1")).toEqual([{ line_no: 1, product: "Cooking oil 1L", quantity: 2, unit_price: "3.20" }]);
    expect(await linesOf(aliceOrg, "SHARED-1")).toEqual([{ line_no: 1, product: "Stapler", quantity: 1, unit_price: "15.00" }]);
  });
});

describe("create_order: bad input", () => {
  it("is refused with a message that says how to fix it, and saves nothing", async () => {
    const before = await saved(aliceOrg);
    const good = { order_ref: "HS-2301", customer_email: "aisha.khan@example.com", lines: [{ product: "Stapler", quantity: 1 }] };
    const bad: [Record<string, unknown>, string][] = [
      [{ ...good, order_ref: "HS 2301" }, "order_ref must be 1 to 40 letters, digits or hyphens"],
      [{ ...good, order_ref: "" }, "order_ref must be 1 to 40 letters, digits or hyphens"],
      [{ ...good, order_ref: "X".repeat(41) }, "order_ref must be 1 to 40 letters, digits or hyphens"],
      [{ ...good, order_ref: "HS-1'; DROP TABLE sales; --" }, "order_ref must be 1 to 40 letters, digits or hyphens"],
      [{ ...good, sale_date: "2999-01-01" }, "sale_date can't be in the future."],
      [{ ...good, sale_date: "2026-02-30" }, "sale_date is not a real calendar date."],
      [{ ...good, sale_date: "1999-12-31" }, "sale_date must be 2000-01-01 or later."],
      [{ order_ref: "HS-2301", lines: good.lines }, "customer_email must be the email of one of the company's existing customers."],
      [{ ...good, lines: [] }, "lines must list 1 to 50 products, each with a quantity."],
      [{ ...good, lines: Array.from({ length: 51 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) }, "lines must list 1 to 50 products"],
      [{ ...good, lines: [{ product: "Stapler", quantity: 0 }] }, "quantity must be a whole number from 1 to 10000."],
      [{ ...good, lines: [{ product: "Stapler", quantity: 10_001 }] }, "quantity must be a whole number from 1 to 10000."],
      [{ ...good, lines: [{ product: "Stapler", quantity: 1.5 }] }, "quantity must be a whole number from 1 to 10000."],
      [{ ...good, lines: [{ product: "Stapler", quantity: 1 }, { product: "Stapler", quantity: 2 }] }, "Each product may appear on only one line."],
      [{ ...good, lines: [{ product: "Stapler", quantity: 1, unit_price: 0.01 }] }, "Unknown argument(s): unit_price"],
      [{ ...good, org_id: "demo-cedar-grocers" }, "Unknown argument(s): org_id"],
    ];
    for (const [args, hint] of bad) {
      const result = await call(alice, args);
      const label = JSON.stringify(args).slice(0, 120);
      expect(result.isError, label).toBe(true);
      expect(result.content[0]?.text, label).toContain("Input validation error: Invalid arguments for tool create_order");
      expect(result.content[0]?.text, label).toContain(hint);
    }
    expect(await saved(aliceOrg)).toEqual(before);
  });
});
