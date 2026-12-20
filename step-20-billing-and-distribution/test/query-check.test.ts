import { env } from "cloudflare:workers";
import type { QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newClient, type Query } from "../src/db";
import { compareDesigns } from "../src/sales/compare";
import { createOrder, OrderInputError } from "../src/sales/create-order";
import { describeSchema } from "../src/sales/describe";
import { listOrders, salesSummary } from "../src/sales/orders";
import { salesKpis } from "../src/sales/kpis";
import { answerQuestion } from "../src/sales/questions";
import { COMPARISONS, QUESTIONS, SUMMARY_GROUPS, type ComparisonName, type QuestionName, type SummaryGroup } from "../src/sales/schema";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// The query check: does every tool query filter on its own company, WITHOUT
// row-level security's help?
//
// The data matrix (data-matrix.test.ts) can't answer that. Through the
// connector, row-level security hides the other companies' rows, so a query
// that forgot "org_id = $1" still returns only the right rows: the bug is
// invisible until the day a policy is dropped, a table is added without one,
// or the query runs as a role that bypasses them. So this file runs the
// tools' own query functions, with company A's ID, as a role that sees EVERY
// company's rows: the owner, which on Neon has BYPASSRLS. Here the org_id
// filters are the only thing keeping company B out, so a missing one shows up
// as B's rows.
//
// It runs in a transaction that is always rolled back, so create_order's
// lookups can be tried without saving anything.

const B_MARKERS = ["Usman Tariq", "Hina Raza", "hina.raza@example.com", "Zainab Ali", "Basmati rice", "Cooking oil", "CL-50"];

const orgA = `query-check-a-${crypto.randomUUID()}`;

beforeAll(async () => {
  // B is the demo Cedar Lane Grocers company itself, already in every test database.
  await copyCompanyData("demo-harbor-supply", orgA);
}, 60_000);

afterAll(async () => {
  await deleteCompanyData(orgA);
}, 60_000);

// Runs `work` as the owner with row-level security switched OFF for this
// transaction, and checks that this really means "sees everything".
async function withoutRowLevelSecurity<T>(work: (query: Query) => Promise<T>): Promise<T> {
  const client = newClient(env.TEST_OWNER_DATABASE_URL, "the query check");
  await client.connect();
  try {
    await client.query("BEGIN");
    // row_security = off makes Postgres raise an error, instead of quietly
    // filtering, if any policy would still apply to this role. So if this
    // passes, nothing but the queries' own WHERE clauses is filtering rows.
    await client.query("SET LOCAL row_security = off");
    const query: Query = async <R extends QueryResultRow>(text: string, values?: unknown[]) => (await client.query<R>(text, values)).rows;
    return await work(query);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

function expectNoB(seen: unknown, where: string): void {
  const text = JSON.stringify(seen);
  for (const marker of B_MARKERS) expect(text, `${where} returned company B's "${marker}"`).not.toContain(marker);
}

describe("the query check: every tool query filters on org_id by itself", () => {
  it("runs as a role that really sees every company (or the check would prove nothing)", async () => {
    const [owner] = await ownerRows<{ bypass: boolean }>("SELECT rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user");
    expect(owner?.bypass).toBe(true);
    const companies = await withoutRowLevelSecurity((query) => query<{ org_id: string }>("SELECT DISTINCT org_id FROM sales"));
    expect(companies.map((c) => c.org_id)).toEqual(expect.arrayContaining([orgA, "demo-cedar-grocers"]));
  });

  for (const question of Object.keys(QUESTIONS) as QuestionName[]) {
    it(`answer_business_question ${question}`, async () => {
      const answer = await withoutRowLevelSecurity((query) => answerQuestion(query, orgA, question, { from: null, to: null, limit: 50 }));
      expectNoB(answer, question);
    });
  }

  for (const question of Object.keys(COMPARISONS) as ComparisonName[]) {
    it(`compare_designs ${question}`, async () => {
      expectNoB(await withoutRowLevelSecurity((query) => compareDesigns(query, orgA, question)), question);
    });
  }

  it("describe_schema counts only A's rows", async () => {
    const tables = await withoutRowLevelSecurity((query) => describeSchema(query, orgA));
    expect(tables.find((t) => t.name === "sales")?.rows_for_your_company).toBe(9);
  });

  it("list_orders, with and without filters, returns only A's orders", async () => {
    const none = { from: null, to: null, customer: null, product: null };
    for (const filters of [none, { ...none, customer: "a" }, { ...none, product: "a" }, { ...none, from: "2000-01-01", to: "2100-01-01" }]) {
      const page = await withoutRowLevelSecurity((query) => listOrders(query, { orgId: orgA, userId: "user-a" }, filters, { limit: 50, cursor: null }));
      expectNoB(page, `list_orders ${JSON.stringify(filters)}`);
      expect(page.matching.orders, JSON.stringify(filters)).toBeLessThanOrEqual(9);
      expect(page.orders.every((o) => o.order_ref.startsWith("HS-")), JSON.stringify(filters)).toBe(true);
    }
  });

  for (const group of Object.keys(SUMMARY_GROUPS) as SummaryGroup[]) {
    it(`get_sales_summary by ${group}`, async () => {
      const summary = await withoutRowLevelSecurity((query) => salesSummary(query, orgA, group, { from: null, to: null, limit: 50 }));
      expectNoB(summary, group);
      expect(summary.totals.orders).toBe(9);
    });
  }

  it("get_sales_kpis counts only A's orders", async () => {
    const result = await withoutRowLevelSecurity((query) => salesKpis(query, orgA, "2026-01-01", "2026-12-31", "2026-12-19"));
    expect(result.kpis.map((k) => k.value)).toEqual(["460.25", 9, 38, "51.14"]);
  });

  it("create_order's lookups don't find B's customer or B's product", async () => {
    const order = (email: string, product: string) => ({ orderRef: "QC-1", saleDate: "2026-01-01", customerEmail: email, lines: [{ product, quantity: 1 }] });
    const theirCustomer = withoutRowLevelSecurity((query) => createOrder(query, orgA, order("hina.raza@example.com", "Stapler")));
    await expect(theirCustomer).rejects.toThrow(/No customer with the email/);
    const theirProduct = withoutRowLevelSecurity((query) => createOrder(query, orgA, order("bilal.ahmed@example.com", "Basmati rice 5kg")));
    await expect(theirProduct).rejects.toBeInstanceOf(OrderInputError);
    await expect(theirProduct).rejects.toThrow(/No product named "Basmati rice 5kg"/);
  });
});
