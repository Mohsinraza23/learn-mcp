import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { askMcp, connectNewUser, connectToCompany, mcpRequest } from "./helpers";
import { copyCompanyData, deleteCompanyData } from "./seed";

// Two people, one server, over MCP (step 17). Each signs in through OAuth and
// works through tools only, as Claude would for them. Everything one of them
// makes is then looked for by the other, with the ID in hand: the most an
// attacker could know.
//
// test/tenancy/ proves that companies stay apart. This file adds the story of
// two whole sessions side by side, and the finer line INSIDE one company: what
// colleagues share (orders, settings) and what stays one person's (drafts,
// confirmations).

type User = Awaited<ReturnType<typeof connectNewUser>>;
type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- tool results vary by tool

async function call(user: User, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const response = await mcpRequest(user.accessToken, "tools/call", { name, arguments: args });
  expect(response.status, name).toBe(200);
  return ((await response.json()) as { result: Result }).result;
}

const order = (ref: string) => ({ order_ref: ref, customer_email: "aisha.khan@example.com", lines: [{ product: "Stapler", quantity: 2 }] });

// Amna and Bilal each have their own company, with the same demo data, so a
// mix-up can't hide behind a customer that doesn't exist. Chen works with Amna.
let amna: User;
let bilal: User;
let chen: User;

beforeAll(async () => {
  [amna, bilal] = [await connectNewUser(), await connectNewUser()];
  await copyCompanyData("demo-harbor-supply", amna.orgId);
  await copyCompanyData("demo-harbor-supply", bilal.orgId);
  const person = await connectNewUser();
  await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), amna.orgId, person.userId, "member", new Date().toISOString())
    .run();
  chen = { ...person, orgId: amna.orgId, accessToken: await connectToCompany(person.browser, amna.orgId) };
}, 180_000);
afterAll(async () => {
  await deleteCompanyData(amna.orgId);
  await deleteCompanyData(bilal.orgId);
}, 120_000);

describe("two users in two companies", () => {
  it("each sees the order they made, and no trace of the other's", async () => {
    expect((await call(amna, "create_order", order("AMNA-1"))).isError).toBeFalsy();
    expect((await call(bilal, "create_order", order("BILAL-1"))).isError).toBeFalsy();
    const [seenByAmna, seenByBilal] = [JSON.stringify(await call(amna, "list_orders", { limit: 50 })), JSON.stringify(await call(bilal, "list_orders", { limit: 50 }))];
    expect(seenByAmna).toContain("AMNA-1");
    expect(seenByAmna).not.toContain("BILAL-1");
    expect(seenByBilal).toContain("BILAL-1");
    expect(seenByBilal).not.toContain("AMNA-1");
  });

  it("answers both at the same moment without mixing them up", async () => {
    const both = await Promise.all(Array.from({ length: 6 }, (_, i) => call(i % 2 ? bilal : amna, "list_orders", { limit: 50 })));
    both.forEach((result, i) => {
      const text = JSON.stringify(result);
      expect(text).toContain(i % 2 ? "BILAL-1" : "AMNA-1");
      expect(text).not.toContain(i % 2 ? "AMNA-1" : "BILAL-1");
    });
  });

  it("settings and the draft one of them saves are invisible to the other", async () => {
    await call(amna, "update_company_settings", { currency: "GBP", fiscal_year_start_month: 4, sales_threshold: 777 });
    await call(amna, "add_to_draft", { lines: [{ product: "Stapler", quantity: 7 }] });
    expect(JSON.stringify(await call(amna, "get_company_settings"))).toContain("777");
    expect(JSON.stringify(await call(bilal, "get_company_settings"))).not.toMatch(/777|GBP/);
    expect(JSON.stringify(await call(bilal, "view_draft"))).not.toContain("Stapler");
  });

  it("an import ID in the other's hands reads like one that never existed", async () => {
    const started = await call(amna, "bulk_import_orders", { csv: "order_ref,sale_date,customer_email,product,quantity\nAMNA-CSV,2026-03-01,aisha.khan@example.com,Stapler,1" });
    const importId = started.structuredContent?.import_id as string;
    expect(importId).toBeTruthy();
    const madeUp = crypto.randomUUID();
    const [real, fake] = [await call(bilal, "get_import_status", { import_id: importId }), await call(bilal, "get_import_status", { import_id: madeUp })];
    expect(real.isError).toBe(true);
    expect(real.content[0]?.text.replace(importId, "ID")).toBe(fake.content[0]?.text.replace(madeUp, "ID"));
  });
});

describe("two users in one company", () => {
  it("share its orders and settings", async () => {
    expect(JSON.stringify(await call(chen, "list_orders", { limit: 50 }))).toContain("AMNA-1");
    expect(JSON.stringify(await call(chen, "get_company_settings"))).toContain("777");
  });

  it("don't share drafts: a colleague's is neither shown, changed nor cleared", async () => {
    expect((await call(chen, "view_draft")).structuredContent).not.toEqual((await call(amna, "view_draft")).structuredContent);
    await call(chen, "add_to_draft", { lines: [{ product: "Ballpoint pens (pack of 10)", quantity: 1 }] });
    await call(chen, "clear_draft");
    expect(JSON.stringify(await call(amna, "view_draft"))).toContain("Stapler");
  });

  it("can't use each other's confirmation", async () => {
    const asked = (await (await askMcp(amna.accessToken, "tools/call", { name: "create_order", arguments: order("AMNA-2") })).json()) as { result: Result };
    const token = asked.result.structuredContent?.confirmation?.confirmation_token as string;
    expect(token).toBeTruthy();
    const response = await askMcp(chen.accessToken, "tools/call", { name: "create_order", arguments: { ...order("AMNA-2"), confirmation_token: token } });
    expect(((await response.json()) as { result: Result }).result.isError).toBe(true);
    expect(JSON.stringify(await call(amna, "list_orders", { limit: 50 }))).not.toContain("AMNA-2");
  });
});
