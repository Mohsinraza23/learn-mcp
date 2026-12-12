import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany, removeCompanyData, SeedError } from "../scripts/demo-data";
import { newClient, neonDatabase } from "../src/db";
import { createServer } from "../src/server";
import { unusedCompanyDeps } from "./fakes";
import { connectNewUser, mcpRequest } from "./helpers";
import { copyCompanyData, deleteCompanyData } from "./seed";

// The three read-only tools, called through the whole Worker as Claude or
// ChatGPT would: a real user signs up, gets a real access token from Better
// Auth, and calls /mcp with it. The company comes from that token only.
//
// Each signed-up user gets a brand-new company. Alice's gets a copy of Harbor
// Street Supplies' data and Bob's a copy of Cedar Lane Grocers' (both designs,
// through the seed code), so the numbers can be checked against the totals
// worked out by hand in NOTES.md. Carol's company has no data at all.

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
type Row = Record<string, string | number | null>;
type Answer = { question: string; title: string; from: string | null; to: string | null; rows: Row[]; truncated: boolean; columns: { name: string; kind: string }[] };
type Comparison = { flat: { rows: Row[] }; normalized: { rows: Row[] }; differences: string[]; anomaly: string };
type TableInfo = { name: string; rows_for_your_company: number; primary_key: string | null; foreign_keys: string[]; unique: string[]; columns: { name: string; type: string; required: boolean; note: string | null }[] };

let alice: string; // token for a company holding Harbor's data
let bob: string; // token for a company holding Cedar's data
let carol: string; // token for a company with no data
let copies: string[] = []; // the companies given copied data, deleted at the end

beforeAll(async () => {
  const [a, b, c] = [await connectNewUser(), await connectNewUser(), await connectNewUser()];
  copies = [a.orgId, b.orgId];
  await copyCompanyData("demo-harbor-supply", a.orgId);
  await copyCompanyData("demo-cedar-grocers", b.orgId);
  [alice, bob, carol] = [a.accessToken, b.accessToken, c.accessToken];
}, 120_000);

// The test database is shared by every test file in the run, and other files
// expect only the two demo companies in it. So the copies go when we're done.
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

// A successful call's structured content.
async function ok<T>(token: string, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await call(token, name, args);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent as T;
}

const ask = (token: string, question: string, extra: Record<string, unknown> = {}) =>
  ok<Answer>(token, "answer_business_question", { question, ...extra });
const compare = (token: string, question: string) => ok<Comparison>(token, "compare_designs", { question });
// Rows as arrays of the named columns, for short, readable expectations.
const pick = (rows: Row[], ...names: string[]) => rows.map((row) => names.map((name) => row[name]));

describe("answer_business_question: the ten questions, against the hand-worked numbers", () => {
  it("monthly_revenue: one row per month with sales, adding up to the year", async () => {
    const answer = await ask(alice, "monthly_revenue", { limit: 12 });
    expect(pick(answer.rows, "month", "orders", "units", "revenue")).toEqual([
      ["2026-01", 1, 8, "89.50"],
      ["2026-02", 1, 1, "12.50"],
      ["2026-03", 2, 9, "111.00"],
      ["2026-04", 1, 10, "35.00"],
      ["2026-05", 1, 1, "18.00"],
      ["2026-06", 2, 4, "74.25"],
      ["2026-07", 1, 5, "120.00"],
    ]);
    expect(answer.truncated).toBe(false);
  });

  it("revenue_summary: the whole year, part of it, one day, and an empty month", async () => {
    expect((await ask(alice, "revenue_summary")).rows).toEqual([
      { orders: 9, units: 38, revenue: "460.25", first_sale: "2026-01-08", last_sale: "2026-07-21" },
    ]);
    expect((await ask(bob, "revenue_summary")).rows).toEqual([
      { orders: 9, units: 30, revenue: "134.45", first_sale: "2026-01-15", last_sale: "2026-11-20" },
    ]);
    // HS-1001 89.50 + HS-1002 12.50 + HS-1003 48.00 + HS-1004 63.00
    const q1 = await ask(alice, "revenue_summary", { from: "2026-01-01", to: "2026-03-31" });
    expect(q1.rows[0]).toMatchObject({ orders: 4, units: 18, revenue: "213.00", last_sale: "2026-03-20" });
    expect(q1).toMatchObject({ from: "2026-01-01", to: "2026-03-31" });
    // One day, both ends included: HS-1007 only (a 13.75 stapler and two 24.00 boxes).
    expect((await ask(alice, "revenue_summary", { from: "2026-06-15", to: "2026-06-15" })).rows[0]).toMatchObject({ orders: 1, units: 3, revenue: "61.75" });
    expect((await ask(alice, "revenue_summary", { from: "2026-12-01", to: "2026-12-31" })).rows).toEqual([
      { orders: 0, units: 0, revenue: "0.00", first_sale: null, last_sale: null },
    ]);
  });

  it("top_products: ranked by revenue, with limit and range", async () => {
    expect(pick((await ask(alice, "top_products")).rows, "rank", "product", "units", "orders", "revenue")).toEqual([
      [1, "Copy paper A4 (box)", 13, 5, "312.00"],
      [2, "Ballpoint pens (pack of 10)", 19, 3, "66.50"],
      [3, "Stapler", 5, 4, "63.75"],
      [4, "Desk organizer", 1, 1, "18.00"],
    ]);
    expect(pick((await ask(bob, "top_products")).rows, "product", "units", "revenue")).toEqual([
      ["Basmati rice 5kg", 7, "68.60"],
      ["Cooking oil 1L", 11, "35.20"],
      ["Dish soap 500ml", 11, "25.05"],
      ["Green tea (100 bags)", 1, "5.60"],
    ]);
    const top2 = await ask(alice, "top_products", { limit: 2 });
    expect(pick(top2.rows, "product")).toEqual([["Copy paper A4 (box)"], ["Ballpoint pens (pack of 10)"]]);
    expect(top2.truncated).toBe(true);
    // From June: HS-1007 (stapler 13.75, 2 × paper), HS-1008 (stapler 12.50), HS-1009 (5 × paper).
    expect(pick((await ask(alice, "top_products", { from: "2026-06-01" })).rows, "product", "units", "orders", "revenue")).toEqual([
      ["Copy paper A4 (box)", 7, 2, "168.00"],
      ["Stapler", 2, 2, "26.25"],
    ]);
  });

  it("best_customers: biggest spenders first, adding up to the company's revenue", async () => {
    const harbor = await ask(alice, "best_customers");
    expect(pick(harbor.rows, "customer", "city", "orders", "total_spent")).toEqual([
      ["Bilal Ahmed", "Karachi", 3, "167.50"],
      ["Aisha Khan", "Lahore", 3, "150.00"],
      ["Sara Malik", "Islamabad", 2, "124.75"],
      ["Omar Farooq", "Multan", 1, "18.00"],
    ]);
    const cedar = await ask(bob, "best_customers");
    expect(pick(cedar.rows, "customer", "orders", "total_spent")).toEqual([
      ["Usman Tariq", 3, "59.10"],
      ["Hina Raza", 3, "46.80"],
      ["Zainab Ali", 1, "16.20"],
      ["Aisha Khan", 1, "6.75"],
      ["Fatima Noor", 1, "5.60"],
    ]);
    const cents = cedar.rows.reduce((sum, row) => sum + Math.round(Number(row.total_spent) * 100), 0);
    expect(cents).toBe(13_445);
  });

  it("revenue_by_category and revenue_by_city", async () => {
    expect(pick((await ask(alice, "revenue_by_category")).rows, "category", "products", "orders", "units", "revenue")).toEqual([
      ["Paper", 1, 5, 13, "312.00"],
      ["Desk tools", 2, 5, 6, "81.75"],
      ["Writing", 1, 3, 19, "66.50"],
    ]);
    expect(pick((await ask(bob, "revenue_by_city")).rows, "city", "customers", "orders", "revenue")).toEqual([
      ["Lahore", 2, 4, "65.85"],
      ["Karachi", 1, 3, "46.80"],
      ["Peshawar", 1, 1, "16.20"],
      ["Quetta", 1, 1, "5.60"],
    ]);
  });

  it("average_order_value: rounded to the cent, with the smallest and largest order", async () => {
    // 460.25 ÷ 9 = 51.138…, and 134.45 ÷ 9 = 14.938…
    expect((await ask(alice, "average_order_value")).rows).toEqual([
      { orders: 9, revenue: "460.25", average_order_value: "51.14", smallest_order: "12.50", largest_order: "120.00" },
    ]);
    expect((await ask(bob, "average_order_value")).rows[0]).toMatchObject({ average_order_value: "14.94" });
  });

  it("repeat_customers and largest_orders", async () => {
    expect(pick((await ask(alice, "repeat_customers")).rows, "customer", "orders", "total_spent", "first_order", "last_order")).toEqual([
      ["Bilal Ahmed", 3, "167.50", "2026-02-14", "2026-07-21"],
      ["Aisha Khan", 3, "150.00", "2026-01-08", "2026-06-16"],
      ["Sara Malik", 2, "124.75", "2026-03-20", "2026-06-15"],
    ]);
    const largest = await ask(alice, "largest_orders", { limit: 3 });
    expect(pick(largest.rows, "order_ref", "sale_date", "customer", "lines", "units", "total")).toEqual([
      ["HS-1009", "2026-07-21", "Bilal Ahmed", 1, 5, "120.00"],
      ["HS-1001", "2026-01-08", "Aisha Khan", 2, 8, "89.50"],
      ["HS-1004", "2026-03-20", "Sara Malik", 3, 7, "63.00"],
    ]);
    expect(largest.truncated).toBe(true);
  });

  it("price_changes: the lines kept at the price actually paid", async () => {
    expect(pick((await ask(alice, "price_changes")).rows, "order_ref", "product", "price_paid", "list_price", "difference")).toEqual([
      ["HS-1007", "Stapler", "13.75", "12.50", "1.25"],
    ]);
    expect(pick((await ask(bob, "price_changes")).rows, "order_ref", "product", "price_paid", "list_price", "difference")).toEqual([
      ["CL-503", "Dish soap 500ml", "2.40", "2.25", "0.15"],
    ]);
  });

  it("says so in words when a list has no rows", async () => {
    const result = await call(alice, "answer_business_question", { question: "largest_orders", from: "2026-12-01", to: "2026-12-31" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ rows: [], truncated: false });
    expect(result.content[0]?.text).toBe("No orders in this range.");
  });
});

describe("compare_designs: the flat spreadsheet against the normalized tables", () => {
  it("total_revenue: a plain SUM over the spreadsheet misses the rows with several values in a cell", async () => {
    const harbor = await compare(alice, "total_revenue");
    expect(harbor.flat.rows).toEqual([{ rows: 11, readable_rows: 10, revenue: "397.25", unreadable_orders: "HS-1004" }]);
    expect(harbor.normalized.rows).toEqual([{ lines: 13, revenue: "460.25" }]);
    expect(harbor.differences.join(" ")).toContain("63.00 is missing");
    expect(harbor.anomaly).toContain("first normal form");

    const cedar = await compare(bob, "total_revenue");
    expect(cedar.flat.rows[0]).toMatchObject({ revenue: "118.25", unreadable_orders: "CL-504" });
    expect(cedar.differences.join(" ")).toContain("16.20 is missing");
  });

  it("customer_count: counting emails in the spreadsheet finds too many customers", async () => {
    const harbor = await compare(alice, "customer_count");
    expect(harbor.flat.rows).toEqual([{ by_email: 5, by_name: 4 }]);
    expect(harbor.normalized.rows).toEqual([{ customers: 4 }]);
    expect((await compare(bob, "customer_count")).flat.rows).toEqual([{ by_email: 6, by_name: 5 }]);
  });

  it("customer_details: two emails for Aisha and two cities for Bilal, one of each now", async () => {
    const harbor = await compare(alice, "customer_details");
    expect(harbor.flat.rows).toEqual([
      { customer: "Aisha Khan", emails: "a.khan@example.com, aisha.khan@example.com", cities: "Lahore", rows: 4 },
      { customer: "Bilal Ahmed", emails: "bilal.ahmed@example.com", cities: "Karachi, Lahore", rows: 3 },
    ]);
    expect(harbor.normalized.rows).toEqual([
      { customer: "Aisha Khan", email: "aisha.khan@example.com", city: "Lahore" },
      { customer: "Bilal Ahmed", email: "bilal.ahmed@example.com", city: "Karachi" },
    ]);
    expect(harbor.differences).toHaveLength(2);
    expect(harbor.differences[1]).toContain("Bilal Ahmed: 2 cities in the spreadsheet (Karachi, Lahore)");
  });

  it("product_prices: the price paid is kept on purpose, the list price once", async () => {
    const harbor = await compare(alice, "product_prices");
    expect(harbor.flat.rows).toEqual([{ product: "Stapler", prices: "12.50, 13.75", lines: 4 }]);
    expect(harbor.normalized.rows).toEqual([{ product: "Stapler", list_price: "12.50", prices_paid: "12.50, 13.75" }]);
    expect((await compare(bob, "product_prices")).flat.rows).toEqual([{ product: "Dish soap 500ml", prices: "2.25, 2.40", lines: 3 }]);
  });
});

describe("describe_schema", () => {
  it("describes every table with its columns, keys and links, and no data rows", async () => {
    const { tables } = await ok<{ tables: TableInfo[] }>(alice, "describe_schema", {});
    expect(tables.map((t) => t.name)).toEqual(["companies", "customers", "categories", "products", "sales", "sale_lines", "staging.flat_sales"]);

    const lines = tables.find((t) => t.name === "sale_lines");
    expect(lines?.primary_key).toBe("PRIMARY KEY (org_id, sale_id, line_no)");
    expect(lines?.foreign_keys).toEqual(
      expect.arrayContaining([expect.stringContaining("FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, product_id)")]),
    );
    expect(lines?.columns.find((c) => c.name === "unit_price")).toMatchObject({ type: "numeric(10,2)", required: true });
    expect(lines?.columns.find((c) => c.name === "unit_price")?.note).toContain("Kept on purpose");

    // Every link between the normalized tables includes the company.
    for (const table of tables.filter((t) => t.name !== "staging.flat_sales")) {
      for (const key of table.foreign_keys) expect(key, table.name).toMatch(/^FOREIGN KEY \(org_id/);
    }
  });

  it("counts only the caller's company's rows", async () => {
    const rows = async (token: string) =>
      Object.fromEntries((await ok<{ tables: TableInfo[] }>(token, "describe_schema", {})).tables.map((t) => [t.name, t.rows_for_your_company]));
    expect(await rows(alice)).toEqual({ companies: 1, customers: 4, categories: 3, products: 4, sales: 9, sale_lines: 13, "staging.flat_sales": 11 });
    expect(await rows(bob)).toMatchObject({ customers: 5, sales: 9, sale_lines: 11, "staging.flat_sales": 10 });
    expect(Object.values(await rows(carol)).every((n) => n === 0)).toBe(true);
  });

  it("describes one table when asked", async () => {
    const { tables } = await ok<{ tables: TableInfo[] }>(alice, "describe_schema", { table: "customers" });
    expect(tables.map((t) => t.name)).toEqual(["customers"]);
    expect(tables[0]?.unique).toEqual(["UNIQUE (org_id, email)"]);
  });
});

describe("tenant isolation through the real Worker", () => {
  const harborNames = ["Bilal Ahmed", "Sara Malik", "Omar Farooq", "Copy paper A4 (box)", "Stapler", "Desk organizer", "HS-10"];
  const cedarNames = ["Usman Tariq", "Hina Raza", "Zainab Ali", "Fatima Noor", "Basmati rice 5kg", "Dish soap", "CL-50"];
  const everything = async (token: string) => {
    const seen = [];
    for (const question of ["best_customers", "top_products", "largest_orders", "price_changes", "repeat_customers"]) seen.push(await ask(token, question, { limit: 50 }));
    for (const question of ["customer_details", "product_prices", "total_revenue"]) seen.push(await compare(token, question));
    return JSON.stringify(seen);
  };

  it("never shows one company another company's rows", async () => {
    const aliceSees = await everything(alice);
    const bobSees = await everything(bob);
    for (const name of cedarNames) expect(aliceSees, name).not.toContain(name);
    for (const name of harborNames) expect(bobSees, name).not.toContain(name);
    // Sixteen calls one after another, each a round trip to Neon of 1 to 3
    // seconds: the default 30 seconds is too short on a slow connection.
  }, 90_000);

  it("shows a company with no data nothing at all, not someone else's data", async () => {
    expect((await ask(carol, "best_customers")).rows).toEqual([]);
    expect((await ask(carol, "revenue_summary")).rows[0]).toMatchObject({ orders: 0, revenue: "0.00" });
    const total = await compare(carol, "total_revenue");
    expect(total.flat.rows[0]).toMatchObject({ rows: 0, revenue: "0.00" });
    expect(total.differences).toEqual([]);
    expect((await compare(carol, "customer_details")).flat.rows).toEqual([]);
  });

  it("has no company or SQL argument, and refuses one if the model sends it anyway", async () => {
    const response = await mcpRequest(alice, "tools/list");
    const listed = (await response.json()) as {
      result: { tools: { name: string; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: boolean } }[] };
    };
    const tools = listed.result.tools.filter((t) => ["describe_schema", "answer_business_question", "compare_designs"].includes(t.name));
    expect(tools).toHaveLength(3);
    for (const tool of tools) {
      const properties = Object.keys(tool.inputSchema.properties ?? {});
      expect(properties.some((p) => /org|company|tenant|user|sql|query/i.test(p)), tool.name).toBe(false);
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
    }

    for (const [tool, args, unknown] of [
      ["answer_business_question", { question: "revenue_summary", org_id: "demo-cedar-grocers" }, "org_id"],
      ["answer_business_question", { question: "revenue_summary", sql: "SELECT * FROM sales" }, "sql"],
      ["compare_designs", { question: "total_revenue", org_id: "demo-cedar-grocers" }, "org_id"],
    ] as const) {
      const result = await call(alice, tool, args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(`Unknown argument(s): ${unknown}`);
    }
  });
});

describe("bad input", () => {
  it("is refused with a message that says how to fix it", async () => {
    const bad: [string, Record<string, unknown>, string][] = [
      ["answer_business_question", {}, "question must be one of: monthly_revenue,"],
      ["answer_business_question", { question: "SELECT * FROM sales" }, "question must be one of:"],
      ["answer_business_question", { question: "top_products", limit: 0 }, "limit must be a whole number from 1 to 50."],
      ["answer_business_question", { question: "top_products", limit: 51 }, "limit must be a whole number from 1 to 50."],
      ["answer_business_question", { question: "top_products", limit: 2.5 }, "limit must be a whole number from 1 to 50."],
      ["answer_business_question", { question: "top_products", from: "2026-05-01", to: "2026-01-01" }, "from must be on or before to."],
      ["answer_business_question", { question: "revenue_summary", from: "2026-02-30" }, "from is not a real calendar date."],
      ["answer_business_question", { question: "revenue_summary", to: "03/31/2026" }, "to must be a date written as YYYY-MM-DD"],
      ["answer_business_question", { question: "revenue_summary", from: "2000-01-01", to: "2026-12-31" }, "The range can be at most 3660 days"],
      ["compare_designs", {}, "question must be one of: total_revenue, customer_count, customer_details, product_prices."],
      ["compare_designs", { question: "monthly_revenue" }, "question must be one of:"],
      ["describe_schema", { table: "user" }, "table must be one of: companies,"],
      ["describe_schema", { table: "pg_catalog.pg_class" }, "table must be one of:"],
    ];
    for (const [tool, args, hint] of bad) {
      const result = await call(alice, tool, args);
      expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
      const text = result.content[0]?.text ?? "";
      expect(text, `${tool} ${JSON.stringify(args)}`).toContain(`Input validation error: Invalid arguments for tool ${tool}`);
      expect(text, `${tool} ${JSON.stringify(args)}`).toContain(hint);
    }
  });
});

describe("the seed (scripts/demo-data.ts)", () => {
  const withClient = async <T>(work: (client: ReturnType<typeof newClient>) => Promise<T>): Promise<T> => {
    const client = newClient(env.TEST_OWNER_DATABASE_URL, "seed test");
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };

  it("copies both designs, refuses a second copy, and removes everything", async () => {
    const orgId = `seed-check-${crypto.randomUUID()}`;
    await withClient(async (client) => {
      try {
        expect(await copyDemoCompany(client, "demo-harbor-supply", orgId, "Seed check")).toEqual({ sales: 9, lines: 13, flatRows: 11 });
        const staging = await client.query<{ n: number }>(
          `SELECT (SELECT count(*) FROM staging.sale_lines_1nf WHERE org_id = $1)::int
                + (SELECT count(*) FROM staging.sales_2nf WHERE org_id = $1)::int
                + (SELECT count(*) FROM staging.sale_lines_2nf WHERE org_id = $1)::int AS n`,
          [orgId],
        );
        expect(staging.rows[0]?.n).toBe(13 + 9 + 13);
        await expect(copyDemoCompany(client, "demo-harbor-supply", orgId, "Again")).rejects.toThrow("already has sales data");
      } finally {
        expect(await removeCompanyData(client, orgId)).toMatchObject({ sales: 9 });
      }
      const left = await client.query("SELECT 1 FROM companies WHERE org_id = $1 UNION ALL SELECT 1 FROM staging.flat_sales WHERE org_id = $1", [orgId]);
      expect(left.rowCount).toBe(0);
    });
  });

  it("never copies into, or removes, a demo company", async () => {
    await withClient(async (client) => {
      await expect(copyDemoCompany(client, "demo-harbor-supply", "demo-cedar-grocers", "x")).rejects.toThrow(SeedError);
      await expect(removeCompanyData(client, "demo-harbor-supply")).rejects.toThrow("is a demo company");
    });
  });
});

describe("a database that doesn't answer", () => {
  it("gives the model a clear error within the time limit, not a hang", async () => {
    // The same server, but its database is an address that never answers
    // (192.0.2.1 is reserved for documentation), with a 1-second connect limit.
    const handler = createMcpHandler(
      () =>
        createServer({
          tenant: { userId: "u", orgId: "org-timeout", role: "member", tier: "shared", databaseBinding: null, requestId: "req-timeout" },
          listMembers: () => Promise.resolve({ members: [], total: 0 }),
          database: neonDatabase("postgresql://nobody:nothing@192.0.2.1:5432/none", { connectTimeoutMs: 1_000 }),
          ...unusedCompanyDeps,
        }),
      { route: "/mcp" },
    );
    const started = Date.now();
    const response = await handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "answer_business_question",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "answer_business_question",
            arguments: { question: "revenue_summary" },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
      env,
      createExecutionContext(),
    );
    const message = (await response.json()) as { result: ToolResult };
    expect(message.result.isError).toBe(true);
    expect(message.result.content[0]?.text).toContain("the sales database did not answer in time");
    expect(message.result.content[0]?.text).toContain("try the same call again");
    expect(Date.now() - started).toBeLessThan(8_000);
  });
});
