import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeCursor } from "../src/sales/orders";
import { connectNewUser, mcpRequest } from "./helpers";
import { copyCompanyData, deleteCompanyData } from "./seed";

// list_orders and get_sales_summary, called through the whole Worker as Claude
// or ChatGPT would, with real tokens. As in sales.test.ts, Alice's new company
// gets a copy of Harbor Street Supplies' data, Bob's a copy of Cedar Lane
// Grocers', and Carol's has none.
//
// Harbor's nine orders, newest first (the numbers NOTES.md worked out in step 5):
//   HS-1009 2026-07-21 Bilal Ahmed  1 line   5 units 120.00
//   HS-1008 2026-06-16 Aisha Khan   1 line   1 unit   12.50
//   HS-1007 2026-06-15 Sara Malik   2 lines  3 units  61.75
//   HS-1006 2026-05-02 Omar Farooq  1 line   1 unit   18.00
//   HS-1005 2026-04-11 Bilal Ahmed  1 line  10 units  35.00
//   HS-1004 2026-03-20 Sara Malik   3 lines  7 units  63.00
//   HS-1003 2026-03-03 Aisha Khan   1 line   2 units  48.00
//   HS-1002 2026-02-14 Bilal Ahmed  1 line   1 unit   12.50
//   HS-1001 2026-01-08 Aisha Khan   2 lines  8 units  89.50

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
type Order = { order_ref: string; sale_date: string; customer: string; lines: number; units: number; total: string };
type OrderPage = { orders: Order[]; matching: { orders: number; revenue: string }; nextCursor: string | null };
type Row = Record<string, string | number | null>;
type Summary = { group_by: string; title: string; rows: Row[]; truncated: boolean; totals: { orders: number; units: number; revenue: string } };
type Answer = { rows: Row[] };

const NEWEST_FIRST = ["HS-1009", "HS-1008", "HS-1007", "HS-1006", "HS-1005", "HS-1004", "HS-1003", "HS-1002", "HS-1001"];

let alice: string;
let bob: string;
let carol: string;
let copies: string[] = [];

beforeAll(async () => {
  const [a, b, c] = [await connectNewUser(), await connectNewUser(), await connectNewUser()];
  copies = [a.orgId, b.orgId];
  await copyCompanyData("demo-harbor-supply", a.orgId);
  await copyCompanyData("demo-cedar-grocers", b.orgId);
  [alice, bob, carol] = [a.accessToken, b.accessToken, c.accessToken];
}, 120_000);

afterAll(async () => {
  for (const orgId of copies) await deleteCompanyData(orgId);
}, 60_000);

async function call(token: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  const message = (await response.json()) as { result?: ToolResult; error?: { message: string } };
  expect(message.error).toBeUndefined();
  return message.result as ToolResult;
}

async function ok<T>(token: string, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await call(token, name, args);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent as T;
}

const list = (token: string, args: Record<string, unknown> = {}) => ok<OrderPage>(token, "list_orders", args);
const summary = (token: string, args: Record<string, unknown>) => ok<Summary>(token, "get_sales_summary", args);
const refs = (page: OrderPage) => page.orders.map((o) => o.order_ref);

// Follows nextCursor to the end, with the same filters, and returns each page.
async function allPages(token: string, args: Record<string, unknown>): Promise<OrderPage[]> {
  const pages: OrderPage[] = [];
  let cursor: string | null = null;
  do {
    const page: OrderPage = await list(token, { ...args, ...(cursor ? { cursor } : {}) });
    pages.push(page);
    cursor = page.nextCursor;
    expect(pages.length, "too many pages: the cursor is not moving forward").toBeLessThan(20);
  } while (cursor);
  return pages;
}

describe("list_orders: pages", () => {
  it("returns the newest orders first, with each order's lines, units and total", async () => {
    const page = await list(alice, { limit: 3 });
    expect(page.orders).toEqual([
      { order_ref: "HS-1009", sale_date: "2026-07-21", customer: "Bilal Ahmed", lines: 1, units: 5, total: "120.00" },
      { order_ref: "HS-1008", sale_date: "2026-06-16", customer: "Aisha Khan", lines: 1, units: 1, total: "12.50" },
      { order_ref: "HS-1007", sale_date: "2026-06-15", customer: "Sara Malik", lines: 2, units: 3, total: "61.75" },
    ]);
    expect(page.matching).toEqual({ orders: 9, revenue: "460.25" });
    expect(page.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("walks every order exactly once, in order, and the last page has no cursor", async () => {
    const pages = await allPages(alice, { limit: 4 });
    expect(pages.map(refs)).toEqual([NEWEST_FIRST.slice(0, 4), NEWEST_FIRST.slice(4, 8), NEWEST_FIRST.slice(8)]);
    expect(pages.at(-1)?.nextCursor).toBeNull();
    // Every page carries the same totals for the whole result.
    for (const page of pages) expect(page.matching).toEqual({ orders: 9, revenue: "460.25" });
  });

  it("gives no cursor when everything fits on one page", async () => {
    const page = await list(alice);
    expect(refs(page)).toEqual(NEWEST_FIRST);
    expect(page.nextCursor).toBeNull();
  });

  it("keeps the text short and points to the next page", async () => {
    const result = await call(alice, "list_orders", { limit: 2 });
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("2 order(s) on this page, newest first. 9 order(s) match in all, worth 460.25.");
    expect(text).toContain("- HS-1009 2026-07-21 Bilal Ahmed: 1 line(s), 5 unit(s), 120.00");
    expect(text).toContain('call list_orders with cursor "');
    // Two orders and the instructions: well under what a model can hold.
    expect(text.length).toBeLessThan(600);
    expect(JSON.stringify(result.structuredContent).length).toBeLessThan(800);
  });
});

describe("list_orders: filters", () => {
  it("by date range, both ends included", async () => {
    const march = await list(alice, { from: "2026-03-01", to: "2026-03-31" });
    expect(refs(march)).toEqual(["HS-1004", "HS-1003"]);
    expect(march.matching).toEqual({ orders: 2, revenue: "111.00" });
    expect(refs(await list(alice, { from: "2026-06-16", to: "2026-06-16" }))).toEqual(["HS-1008"]);
    expect(refs(await list(alice, { to: "2026-02-14" }))).toEqual(["HS-1002", "HS-1001"]);
  });

  it("by customer name or email, ignoring case", async () => {
    const aisha = await list(alice, { customer: "AISHA" });
    expect(refs(aisha)).toEqual(["HS-1008", "HS-1003", "HS-1001"]);
    expect(aisha.matching).toEqual({ orders: 3, revenue: "150.00" });
    // Only Bilal's email contains this text; it matches no one's name.
    expect(refs(await list(alice, { customer: "bilal.ahmed@" }))).toEqual(["HS-1009", "HS-1005", "HS-1002"]);
  });

  it("by product: orders with at least one line for it, valued in full", async () => {
    const staplers = await list(alice, { product: "stapler" });
    expect(refs(staplers)).toEqual(["HS-1008", "HS-1007", "HS-1004", "HS-1002"]);
    // The whole orders' value, not only their stapler lines: 12.50 + 61.75 + 63.00 + 12.50.
    expect(staplers.matching).toEqual({ orders: 4, revenue: "149.75" });
  });

  it("combines filters, and pages through a filtered result", async () => {
    const one = await list(alice, { customer: "sara", product: "paper", from: "2026-06-01" });
    expect(refs(one)).toEqual(["HS-1007"]);
    expect(one.matching).toEqual({ orders: 1, revenue: "61.75" });

    const pages = await allPages(alice, { product: "stapler", limit: 2 });
    expect(pages.map(refs)).toEqual([["HS-1008", "HS-1007"], ["HS-1004", "HS-1002"]]);
  });

  it("matches filter text as plain text, not as a pattern", async () => {
    // In SQL's LIKE, % means "anything" and _ means "any one character".
    for (const text of ["%", "_", "%%", "\\"]) {
      const result = await call(alice, "list_orders", { customer: text });
      expect(result.isError, text).toBeFalsy();
      expect(result.structuredContent, text).toMatchObject({ orders: [], matching: { orders: 0, revenue: "0.00" }, nextCursor: null });
      expect(result.content[0]?.text, text).toBe("No orders match these filters.");
    }
    expect(refs(await list(alice, { product: "(pack of 10)" }))).toEqual(["HS-1005", "HS-1004", "HS-1001"]);
  });
});

describe("list_orders: cursors", () => {
  it("refuses a cursor it didn't give out, and says how to start again", async () => {
    for (const cursor of [
      "garbage",
      encodeCursor({ orgId: "o", userId: "u" }, { d: "2026-06-01", id: 1 }).slice(0, 10),
      btoa('{"d":"x","id":1}').replace(/=+$/, ""),
      // A step 6 cursor, with no version, company or user, is refused cleanly.
      btoa('{"d":"2026-06-01","id":1}').replace(/=+$/, ""),
    ]) {
      const result = await call(alice, "list_orders", { cursor });
      expect(result.isError, cursor).toBe(true);
      expect(result.content[0]?.text, cursor).toContain("Call list_orders again without cursor");
    }
  });

  it("refuses a cursor with characters no cursor has", async () => {
    const result = await call(alice, "list_orders", { cursor: "abc!$" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("cursor must be the nextCursor text from a previous list_orders call");
  });

  it("refuses another company's cursor, and shows none of either company's orders", async () => {
    const alicesCursor = (await list(alice, { limit: 1 })).nextCursor;
    expect(alicesCursor).not.toBeNull();
    const result = await call(bob, "list_orders", { cursor: alicesCursor });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Call list_orders again without cursor");
    expect(JSON.stringify(result)).not.toMatch(/HS-10|CL-50/);
    // Alice's own cursor still works for Alice.
    expect(refs(await list(alice, { limit: 1, cursor: alicesCursor }))).toEqual(["HS-1008"]);
  });
});

describe("get_sales_summary", () => {
  const ask = (token: string, question: string, extra: Record<string, unknown> = {}) =>
    ok<Answer>(token, "answer_business_question", { question, limit: 50, ...extra });

  it("by month: the same rows as answer_business_question's monthly_revenue, with the year's totals", async () => {
    const months = await summary(alice, { group_by: "month" });
    expect(months.rows).toEqual((await ask(alice, "monthly_revenue")).rows);
    expect(months.rows).toHaveLength(7);
    expect(months.totals).toEqual({ orders: 9, units: 38, revenue: "460.25" });
    expect(months.truncated).toBe(false);
  });

  it("by product and by customer, for each company", async () => {
    expect((await summary(alice, { group_by: "product" })).rows).toEqual((await ask(alice, "top_products")).rows);
    const cedar = await summary(bob, { group_by: "customer" });
    expect(cedar.rows).toEqual((await ask(bob, "best_customers")).rows);
    expect(cedar.totals).toEqual({ orders: 9, units: 30, revenue: "134.45" });
  });

  it("cuts the groups at limit, but the totals still count every group", async () => {
    const top2 = await summary(alice, { group_by: "product", limit: 2 });
    expect(top2.rows.map((r) => r.product)).toEqual(["Copy paper A4 (box)", "Ballpoint pens (pack of 10)"]);
    expect(top2.truncated).toBe(true);
    expect(top2.totals.revenue).toBe("460.25");
  });

  it("counts only the range asked for", async () => {
    const june = await summary(alice, { group_by: "product", from: "2026-06-01" });
    expect(june.rows).toEqual((await ask(alice, "top_products", { from: "2026-06-01" })).rows);
    // HS-1007 61.75 + HS-1008 12.50 + HS-1009 120.00
    expect(june.totals).toEqual({ orders: 3, units: 9, revenue: "194.25" });

    const empty = await call(alice, "get_sales_summary", { group_by: "month", from: "2026-12-01", to: "2026-12-31" });
    expect(empty.isError).toBeFalsy();
    expect(empty.content[0]?.text).toBe("No sales from 2026-12-01 to 2026-12-31, so there is nothing to summarize.");
    expect(empty.structuredContent).toMatchObject({ rows: [], totals: { orders: 0, units: 0, revenue: "0.00" } });
  });

  it("says what the rows are and the totals in its text", async () => {
    const result = await call(alice, "get_sales_summary", { group_by: "customer", limit: 2 });
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("Best customers by total spent. In all: 9 order(s), 38 unit(s), 460.25.");
    expect(text).toContain("Only the first 2 group(s) are shown; the totals include the rest.");
  });
});

describe("tenant isolation and empty companies", () => {
  it("never lists or counts another company's orders", async () => {
    const harbor = JSON.stringify(await allPages(alice, { limit: 2 }));
    const cedar = JSON.stringify(await allPages(bob, { limit: 2 }));
    for (const name of ["CL-50", "Usman Tariq", "Hina Raza", "Basmati", "Dish soap"]) expect(harbor, name).not.toContain(name);
    for (const name of ["HS-10", "Bilal Ahmed", "Sara Malik", "Stapler", "Copy paper"]) expect(cedar, name).not.toContain(name);
    // Aisha Khan is a customer of both companies, with her own orders in each.
    expect(refs(await list(bob, { customer: "aisha" }))).toEqual(["CL-508"]);
    for (const group_by of ["month", "product", "customer"]) {
      expect(JSON.stringify(await summary(bob, { group_by })), group_by).not.toMatch(/Stapler|Copy paper|Bilal|Sara Malik/);
    }
  });

  it("shows a company with no data nothing at all", async () => {
    expect(await list(carol)).toEqual({ orders: [], matching: { orders: 0, revenue: "0.00" }, nextCursor: null });
    const none = await summary(carol, { group_by: "customer" });
    expect(none.rows).toEqual([]);
    expect(none.totals).toEqual({ orders: 0, units: 0, revenue: "0.00" });
  });
});

describe("bad input", () => {
  it("is refused with a message that says how to fix it", async () => {
    const bad: [string, Record<string, unknown>, string][] = [
      ["list_orders", { limit: 0 }, "limit must be a whole number from 1 to 50."],
      ["list_orders", { limit: 51 }, "limit must be a whole number from 1 to 50."],
      ["list_orders", { from: "2026-05-01", to: "2026-01-01" }, "from must be on or before to."],
      ["list_orders", { from: "2026-02-30" }, "from is not a real calendar date."],
      ["list_orders", { customer: "   " }, "customer must be 1 to 100 characters"],
      ["list_orders", { product: "x".repeat(101) }, "product must be 1 to 100 characters"],
      ["list_orders", { org_id: "demo-cedar-grocers" }, "Unknown argument(s): org_id"],
      ["list_orders", { sql: "SELECT 1" }, "Unknown argument(s): sql"],
      ["get_sales_summary", {}, "group_by must be one of: month, product, customer."],
      ["get_sales_summary", { group_by: "city" }, "group_by must be one of:"],
      ["get_sales_summary", { group_by: "month", limit: 2.5 }, "limit must be a whole number from 1 to 50."],
      ["get_sales_summary", { group_by: "month", from: "2000-01-01", to: "2026-12-31" }, "The range can be at most 3660 days"],
      ["get_sales_summary", { group_by: "month", org_id: "demo-cedar-grocers" }, "Unknown argument(s): org_id"],
    ];
    for (const [tool, args, hint] of bad) {
      const result = await call(alice, tool, args);
      const label = `${tool} ${JSON.stringify(args)}`;
      expect(result.isError, label).toBe(true);
      expect(result.content[0]?.text, label).toContain(`Input validation error: Invalid arguments for tool ${tool}`);
      expect(result.content[0]?.text, label).toContain(hint);
    }
  });
});
