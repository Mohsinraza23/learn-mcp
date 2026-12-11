import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import policies from "../evals/retrieval.json";
import products from "../evals/products.json";
import { type AsCompany, evalPolicies, evalProducts, type PolicySet, type ProductSet } from "../scripts/retrieval-eval";
import { neonDatabase } from "../src/db";
import { TEST_MODEL, testEmbedder } from "../src/embeddings";

// The retrieval question sets (evals/), run with the test embedder against
// this run's test database, whose demo companies were loaded with it by
// test/global-setup.ts. The same eval as `npm run eval:retrieval`, so the
// build fails here if a change makes retrieval worse than the pass marks
// recorded for test-hash-v1. (bge-m3's own numbers are measured with the real
// model on step-08-dev; see NOTES.md.)

const database = neonDatabase(env.HYPERDRIVE.connectionString);
const asCompany: AsCompany = (orgId, work) => database.forTenant({ orgId }, work);

describe("the retrieval question sets, with the test embedder", () => {
  it("policies: found in the top three and correct abstentions stay at or above their pass marks", async () => {
    const lines: string[] = [];
    const result = await evalPolicies(policies as PolicySet, asCompany, testEmbedder(), (line) => lines.push(line));
    expect((policies as PolicySet).pass[TEST_MODEL]).toBeDefined();
    expect(result.failed, lines.join("\n")).toBe(false);
  }, 60_000);

  it("products: found first and correct abstentions stay at or above their pass marks", async () => {
    const lines: string[] = [];
    const result = await evalProducts(products as ProductSet, asCompany, testEmbedder(), (line) => lines.push(line));
    expect((products as ProductSet).pass[TEST_MODEL]).toBeDefined();
    expect(result.failed, lines.join("\n")).toBe(false);
  }, 60_000);
});
