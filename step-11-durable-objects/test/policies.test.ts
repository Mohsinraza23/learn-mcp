import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { neonDatabase } from "../src/db";
import { EMBEDDING_DIMENSIONS, TEST_MODEL, testEmbed, toPgVector } from "../src/embeddings";
import { PolicyFormatError, splitIntoPassages, textToEmbed } from "../src/policies/split";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// Migration 0008 and the policy loader: one passage per rule with the line a
// person sees, 1,024-number vectors only, and passages under the same forced
// row-level security as every other business row.

describe("splitIntoPassages: one passage per numbered rule", () => {
  const doc = ["# Returns", "Owner: Operations.", "", "1. Unopened items within 30 days.", "2. Opened items only if faulty.", ""].join("\n");

  it("keeps each rule's line in the file, counting the title and blank lines", () => {
    expect(splitIntoPassages(doc)).toEqual({
      title: "Returns",
      passages: [
        { line: 4, content: "Unopened items within 30 days." },
        { line: 5, content: "Opened items only if faulty." },
      ],
    });
  });

  it("embeds the title with the rule", () => {
    expect(textToEmbed("Returns", { line: 4, content: "Unopened items within 30 days." })).toBe("Returns: Unopened items within 30 days.");
  });

  it.each([
    ["no title", "1. A rule.", /first line must be the title/],
    ["no rules", "# Returns\nJust prose.", /no numbered rules/],
    ["rules out of order", "# Returns\n1. One.\n3. Three.", /rule 3, but rule 2/],
    ["a document that is too large", `# Big\n1. ${"x".repeat(20_001)}`, /limit is 20000/],
  ])("refuses %s", (_name, text, message) => {
    expect(() => splitIntoPassages(text)).toThrow(PolicyFormatError);
    expect(() => splitIntoPassages(text)).toThrow(message);
  });
});

describe("the policy tables, as the connector role", () => {
  const database = () => neonDatabase(env.HYPERDRIVE.connectionString);
  const orgA = `policies-a-${crypto.randomUUID()}`;
  const orgB = `policies-b-${crypto.randomUUID()}`;

  beforeAll(async () => {
    // Harbor's copy for A (10% discount limit), Cedar's for B (5%). The seed
    // copies the passages and their embeddings with the rest of the data.
    await copyCompanyData("demo-harbor-supply", orgA);
    await copyCompanyData("demo-cedar-grocers", orgB);
  }, 120_000);

  afterAll(async () => {
    for (const orgId of [orgA, orgB]) await deleteCompanyData(orgId);
  }, 60_000);

  it("the test setup loaded three documents for each demo company, one passage per rule, each with a 1,024-number test vector", async () => {
    const rows = await ownerRows<{ org_id: string; documents: number; passages: number; dims: number[]; models: string[] }>(
      `SELECT p.org_id, count(DISTINCT p.document_id)::int AS documents, count(*)::int AS passages,
              array_agg(DISTINCT vector_dims(p.embedding)) AS dims, array_agg(DISTINCT p.embedding_model) AS models
       FROM policy_passages AS p WHERE p.org_id LIKE 'demo-%' GROUP BY 1 ORDER BY 1`,
    );
    expect(rows).toEqual([
      { org_id: "demo-cedar-grocers", documents: 3, passages: 16, dims: [EMBEDDING_DIMENSIONS], models: [TEST_MODEL] },
      { org_id: "demo-harbor-supply", documents: 3, passages: 16, dims: [EMBEDDING_DIMENSIONS], models: [TEST_MODEL] },
    ]);
  });

  it("every sample product has a description and an embedding of it", async () => {
    const [row] = await ownerRows<{ missing: number }>(
      "SELECT count(*)::int AS missing FROM products WHERE org_id LIKE 'demo-%' AND (description IS NULL OR description_embedding IS NULL)",
    );
    expect(row?.missing).toBe(0);
  });

  it("each company sees its own discount rule, and only its own passages", async () => {
    for (const [orgId, limit, other] of [[orgA, "up to 10%", "up to 5%"], [orgB, "up to 5%", "up to 10%"]] as const) {
      const rows = await database().forTenant({ orgId }, (query) =>
        query<{ org_id: string; content: string }>("SELECT org_id, content FROM policy_passages WHERE document_id = 'discounts' ORDER BY line"),
      );
      // Positive control first: the company's own rules come back.
      expect(rows.length).toBeGreaterThan(0);
      expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([orgId]));
      expect(rows[0]?.content).toContain(limit);
      expect(rows.map((r) => r.content).join(" ")).not.toContain(other);
    }
  });

  it("a nearest-neighbour search with no org_id filter still returns only the company's passages", async () => {
    // The question matches Cedar's wording as well as Harbor's, so only
    // row-level security keeps B's passages out of A's results.
    const question = toPgVector(testEmbed("Can a new customer get a discount on their first order?"));
    const rows = await database().forTenant({ orgId: orgA }, (query) =>
      query<{ org_id: string }>("SELECT org_id FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 50", [question]),
    );
    expect(rows).toHaveLength(16);
    expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([orgA]));
  });

  it("the connector can read passages but not write them (prompt 6 grants that with its own migration)", async () => {
    const attempt = database().forTenant(
      { orgId: orgA },
      (query) => query("DELETE FROM policy_passages WHERE org_id = $1", [orgA]),
      { write: true },
    );
    await expect(attempt).rejects.toThrow(/permission denied/);
  });

  it("a vector that isn't 1,024 numbers long can't be stored", async () => {
    const [row] = await ownerRows<{ ok: boolean }>("SELECT $1::vector(1024) IS NOT NULL AS ok", [toPgVector(new Array(1024).fill(0.1))]);
    expect(row?.ok).toBe(true);
    await expect(ownerRows("SELECT $1::vector(1024)", [toPgVector(new Array(768).fill(0.1))])).rejects.toThrow(/expected 1024 dimensions/);
  });
});
