import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_DOCUMENT_CHARS } from "../src/policies/split";
import { connectNewUser, mcpRequest } from "./helpers";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// search_sales_policy, find_products and add_policy_document, through /mcp as
// a signed-up owner whose company holds a copy of Harbor Street Supplies. The
// Worker embeds with the test embedder (vitest.config.ts), whose threshold is
// 0.3, so these tests need no network. Cross-company checks, with the
// dedicated-tier company, are in test/tenancy/policy-search.test.ts.

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
type Passage = { document: string; title: string; file: string; line: number; content: string; similarity: number };

let owner: Awaited<ReturnType<typeof connectNewUser>>;
let member: Awaited<ReturnType<typeof connectNewUser>>;

async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}
const text = (result: ToolResult) => result.content[0]?.text ?? "";
const passagesOf = (result: ToolResult) => (result.structuredContent as { passages: Passage[] }).passages;

const passageRows = (orgId: string, documentId: string) =>
  ownerRows<{ line: number; content: string; embedding_model: string }>(
    "SELECT line, content, embedding_model FROM policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
    [orgId, documentId],
  );

beforeAll(async () => {
  owner = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", owner.orgId);
  // A member of their own company: signed up as its owner, then demoted.
  member = await connectNewUser();
  await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'member\' WHERE "userId" = ?1 AND "organizationId" = ?2')
    .bind(member.userId, member.orgId)
    .run();
  await copyCompanyData("demo-harbor-supply", member.orgId);
}, 180_000);

afterAll(async () => {
  for (const user of [owner, member]) if (user) await deleteCompanyData(user.orgId);
}, 60_000);

describe("search_sales_policy", () => {
  it("returns the rule that answers the question, with its document, title, file, line and similarity", async () => {
    const result = await call(owner.accessToken, "search_sales_policy", { question: "Can opened items be returned if they are faulty?" });
    expect(result.isError, text(result)).toBeFalsy();
    const [first] = passagesOf(result);
    expect(first).toMatchObject({ document: "returns", title: "Returns", file: "policies/harbor/returns.md", line: 5 });
    expect(first?.content).toContain("Opened items may be returned within 14 days");
    expect(first?.similarity).toBeGreaterThanOrEqual(0.3);
    expect(passagesOf(result).length).toBeLessThanOrEqual(3);
    expect(result.structuredContent).toMatchObject({ abstained: false, reason: null, model: "test-hash-v1", threshold: 0.3 });
    // The text half tells the model how to cite.
    expect(text(result)).toContain("Returns, line 5");
  });

  it("abstains when nothing is close enough, and tells the model to say so", async () => {
    const result = await call(owner.accessToken, "search_sales_policy", { question: "What is the office wifi password?" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ passages: [], abstained: true, reason: "below_threshold" });
    expect(text(result)).toContain("don't cover it");
  });

  it("says the policies aren't loaded, rather than 'not covered', for a company with none", async () => {
    // A brand-new company: nothing seeded, so no policies at all.
    const fresh = await connectNewUser();
    const result = await call(fresh.accessToken, "search_sales_policy", { question: "Can a customer send back opened items?" });
    expect(result.structuredContent).toMatchObject({ abstained: true, reason: "no_documents" });
    expect(text(result)).toContain("add_policy_document");
  });

  it("refuses a question that is too long, with a message the model can act on", async () => {
    const result = await call(owner.accessToken, "search_sales_policy", { question: "discount ".repeat(80) });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("at most 500 characters");
  });
});

describe("find_products", () => {
  it("finds a product from what the user needs, in their own words", async () => {
    const result = await call(owner.accessToken, "find_products", { description: "a stapler to bind paper together" });
    expect(result.isError, text(result)).toBeFalsy();
    const products = (result.structuredContent as { products: { name: string; category: string }[] }).products;
    expect(products[0]).toMatchObject({ name: "Stapler", category: "Desk tools" });
  });

  it("abstains when nothing in the catalog fits", async () => {
    const result = await call(owner.accessToken, "find_products", { description: "a laptop charger" });
    expect(result.structuredContent).toMatchObject({ products: [], abstained: true, reason: "below_threshold" });
    expect(text(result)).toContain("don't suggest a product");
  });
});

describe("add_policy_document", () => {
  const DELIVERY = "# Delivery\nOwner: Operations.\n\n1. Orders over PKR 10,000 are delivered free within the city.\n2. Same-day delivery costs PKR 500 for orders placed before noon.\n";

  it("adds a document as one passage per rule, and search finds it straight away", async () => {
    const added = await call(owner.accessToken, "add_policy_document", { document_id: "delivery", content: DELIVERY });
    expect(added.isError, text(added)).toBeFalsy();
    expect(added.structuredContent).toEqual({
      document_id: "delivery",
      title: "Delivery",
      passages: 2,
      lines: [4, 5],
      replaced: false,
      changed: true,
      model: "test-hash-v1",
    });
    expect(await passageRows(owner.orgId, "delivery")).toEqual([
      { line: 4, content: "Orders over PKR 10,000 are delivered free within the city.", embedding_model: "test-hash-v1" },
      { line: 5, content: "Same-day delivery costs PKR 500 for orders placed before noon.", embedding_model: "test-hash-v1" },
    ]);
    const found = await call(owner.accessToken, "search_sales_policy", { question: "Is delivery free for large orders in the city?" });
    expect(passagesOf(found)[0]).toMatchObject({ document: "delivery", line: 4, file: "delivery.md" });
  });

  it("adding the same text again changes nothing", async () => {
    const again = await call(owner.accessToken, "add_policy_document", { document_id: "delivery", content: DELIVERY });
    expect(again.structuredContent).toMatchObject({ replaced: true, changed: false, passages: 2 });
    expect(await passageRows(owner.orgId, "delivery")).toHaveLength(2);
  });

  it("replaces the previous version whole: no rule of the old one is left", async () => {
    const replaced = await call(owner.accessToken, "add_policy_document", {
      document_id: "delivery",
      content: "# Delivery\n\n1. Every order is delivered free.\n",
    });
    expect(replaced.structuredContent).toMatchObject({ replaced: true, changed: true, passages: 1, lines: [3] });
    expect(await passageRows(owner.orgId, "delivery")).toEqual([{ line: 3, content: "Every order is delivered free.", embedding_model: "test-hash-v1" }]);
    // The company's other documents are untouched.
    expect(await passageRows(owner.orgId, "discounts")).toHaveLength(6);
  });

  it("refuses a member with a clear Forbidden (403), and stores nothing", async () => {
    const result = await call(member.accessToken, "add_policy_document", { document_id: "delivery", content: DELIVERY });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
    expect(await passageRows(member.orgId, "delivery")).toEqual([]);
    // A member can still search.
    expect((await call(member.accessToken, "search_sales_policy", { question: "Can a customer send back opened items?" })).isError).toBeFalsy();
  });

  it("refuses a document that is too large, saying how to fix it", async () => {
    const content = `# Huge\n1. ${"x".repeat(MAX_DOCUMENT_CHARS)}`;
    const result = await call(owner.accessToken, "add_policy_document", { document_id: "huge", content });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("too large");
    expect(text(result)).toContain("Split the policy");
    expect(await passageRows(owner.orgId, "huge")).toEqual([]);
  });

  it("refuses a document in the wrong format and leaves the old version in place", async () => {
    for (const [content, message] of [
      ["Delivery\n1. A rule.", "first line must be the title"],
      ["# Delivery\nOnly prose here.", "no numbered rules"],
      ["# Delivery\n1. One.\n3. Three.", "rule 2 was expected"],
    ] as const) {
      const result = await call(owner.accessToken, "add_policy_document", { document_id: "delivery", content });
      expect(result.isError, content).toBe(true);
      expect(text(result), content).toContain(message);
      expect(text(result), content).toContain("Nothing was changed");
    }
    expect(await passageRows(owner.orgId, "delivery")).toHaveLength(1);
  });

  it("refuses a document_id that isn't a simple name", async () => {
    const result = await call(owner.accessToken, "add_policy_document", { document_id: "../Discounts", content: DELIVERY });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("lower-case letters, digits and dashes");
  });
});
