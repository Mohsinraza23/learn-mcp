import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ownerRows } from "../owner";
import { call, type Company, DIRECTIONS, expectNothingOf, routedTenant, setUpCompanies, tearDownCompanies, workerDatabase } from "./companies";

// Search by meaning across the tenant line (TENANCY.md, "Proof"), in both
// directions: A, a shared-tier copy of Harbor Street Supplies, and B, a
// dedicated-tier copy of Cedar Lane Grocers in its own database. One company's
// search must never return the other's passage or product, even when the
// question is written in the other company's own words.
//
// Every check has a positive control: the company finds its OWN rule, so a
// search that finds nothing at all can't pass.

type Passage = { document: string; line: number; content: string };

// Per company: words only its policies contain, a question written in its
// own words with the rule that answers it, its own answers to the questions
// both companies ask, and a product request only its catalog answers.
const POLICY = {
  a: {
    markers: ["Schools and colleges", "PKR 200,000", "up to 10%", "Stapler", "Copy paper"],
    ownQuestion: "Do schools and colleges get a discount on copy paper?",
    ownRule: { document: "discounts", line: 8 },
    discountRule: "up to 10%",
    creditRule: "PKR 200,000",
    productRequest: "a stapler to bind paper together",
    product: "Stapler",
  },
  b: {
    markers: ["Restaurants", "PKR 50,000", "up to 5%", "best-before", "Basmati rice", "Cooking oil"],
    ownQuestion: "Do restaurants get a discount on rice or cooking oil?",
    ownRule: { document: "discounts", line: 8 },
    discountRule: "up to 5%",
    creditRule: "PKR 50,000",
    productRequest: "basmati rice for cooking",
    product: "Basmati rice 5kg",
  },
} as const;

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
  const mine = POLICY[selfKey];
  const theirs = POLICY[otherKey];
  const search = async (question: string) => {
    const result = await call(self().user.accessToken, "search_sales_policy", { question });
    expect(result.isError, `${question}: ${result.content[0]?.text}`).toBeFalsy();
    return result;
  };
  const noneOf = (seen: unknown, where: string) => {
    for (const marker of theirs.markers) expect(JSON.stringify(seen), `${where} showed ${other().label}'s "${marker}"`).not.toContain(marker);
    expectNothingOf(other(), seen, where);
  };

  it("finds its own rule from a question in its own words (positive control)", async () => {
    const result = await search(mine.ownQuestion);
    expect((result.structuredContent as { passages: Passage[] }).passages[0]).toMatchObject(mine.ownRule);
    noneOf(result, "its own question");
  });

  it("a question in the other company's own words returns none of the other company's passages", async () => {
    const result = await search(theirs.ownQuestion);
    noneOf(result, "the other company's question");
    // Whatever came back (its own rules, or an abstention) is its own.
    for (const passage of (result.structuredContent as { passages: Passage[] }).passages) {
      expect(JSON.stringify(passage)).not.toContain(theirs.markers[0]);
    }
  });

  it("the same question gets each company's own rule", async () => {
    const discount = await search("What is the most discount a sales rep may give without asking anyone?");
    expect((discount.structuredContent as { passages: Passage[] }).passages[0]?.content).toContain(mine.discountRule);
    noneOf(discount, "the discount question");

    const credit = await search("How high may a customer's unpaid balance go?");
    expect(JSON.stringify((credit.structuredContent as { passages: Passage[] }).passages)).toContain(mine.creditRule);
    noneOf(credit, "the credit question");
  }, LONG);

  it("find_products finds its own product, and never the other company's", async () => {
    const own = await call(self().user.accessToken, "find_products", { description: mine.productRequest });
    expect((own.structuredContent as { products: { name: string }[] }).products[0]?.name).toBe(mine.product);
    const crossing = await call(self().user.accessToken, "find_products", { description: theirs.productRequest });
    expect(crossing.isError).toBeFalsy();
    noneOf(crossing, "find_products with the other company's words");
  });

  it("a document it adds is searchable for itself only, and the other company's document of the same name is untouched", async () => {
    const before = await ownerRows("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'discounts' ORDER BY line", [other().orgId], other().ownerUrl);
    const content = `# Discounts\n\n1. Crosscheck rule for ${self().label}: loyalty vouchers are never accepted.\n`;
    const added = await call(self().user.accessToken, "add_policy_document", { document_id: "discounts", content });
    expect(added.isError, added.content[0]?.text).toBeFalsy();
    expect(added.structuredContent).toMatchObject({ replaced: true, passages: 1 });

    // Positive control: it finds its new rule.
    const own = await search("Are loyalty vouchers accepted?");
    expect(JSON.stringify(own)).toContain(`Crosscheck rule for ${self().label}`);
    // The other company neither finds it nor lost its own discounts document.
    const theirSearch = await call(other().user.accessToken, "search_sales_policy", { question: "Are loyalty vouchers accepted?" });
    // (The other company may find its own crosscheck rule, from its own run of this test.)
    expect(JSON.stringify(theirSearch)).not.toContain(`Crosscheck rule for ${self().label}`);
    const after = await ownerRows("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'discounts' ORDER BY line", [other().orgId], other().ownerUrl);
    expect(before.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  }, LONG);

  it("in the database, a nearest-neighbour query with no WHERE clause sees only its own passages and products", async () => {
    const seen = await workerDatabase().forTenant(routedTenant(self()), async (query) => ({
      passages: await query<{ org_id: string }>("SELECT DISTINCT org_id FROM policy_passages"),
      products: await query<{ org_id: string }>("SELECT DISTINCT org_id FROM products WHERE description_embedding IS NOT NULL"),
    }));
    expect(seen.passages).toEqual([{ org_id: self().orgId }]);
    expect(seen.products).toEqual([{ org_id: self().orgId }]);
  });
});

describe("where the dedicated company's passages live", () => {
  it("B's passages are in its own database only, and A's in the shared one only", async () => {
    const [a, b] = [get("a"), get("b")];
    const count = (orgId: string, url: string) =>
      ownerRows<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [orgId], url).then((r) => r[0]?.n ?? 0);
    expect(await count(b.orgId, b.ownerUrl)).toBeGreaterThan(0);
    expect(await count(b.orgId, a.ownerUrl)).toBe(0);
    expect(await count(a.orgId, a.ownerUrl)).toBeGreaterThan(0);
    expect(await count(a.orgId, b.ownerUrl)).toBe(0);
  });
});
