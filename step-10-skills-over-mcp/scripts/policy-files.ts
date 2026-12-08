// The sample sales policies in policies/<set>/*.md, and loading them into one
// company. Runs in Node: used by `npm run embed` and by the test setup.
//
//   harbor  Harbor Street Supplies' policies (discounts up to 10% without approval)
//   cedar   Cedar Lane Grocers' policies (discounts up to 5% without approval)
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClientBase, QueryResultRow } from "pg";
import { setTenant } from "../src/db.ts";
import type { Embedder } from "../src/embeddings.ts";
import { splitIntoPassages } from "../src/policies/split.ts";
import { embedProductDescriptions, type PolicyDocumentInput, storePolicyDocument, type StoreResult } from "../src/policies/store.ts";

const POLICIES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "policies");

export const POLICY_SETS = ["harbor", "cedar"] as const;
export type PolicySet = (typeof POLICY_SETS)[number];

// Which set each demo company gets.
export const DEMO_POLICY_SETS: Record<string, PolicySet> = {
  "demo-harbor-supply": "harbor",
  "demo-cedar-grocers": "cedar",
};

// Every document in one set, split into passages. A file that breaks the
// format stops the whole load, with the file named.
export async function readPolicySet(set: PolicySet): Promise<PolicyDocumentInput[]> {
  const dir = join(POLICIES_DIR, set);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const documents: PolicyDocumentInput[] = [];
  for (const file of files) {
    const text = await readFile(join(dir, file), "utf8");
    try {
      documents.push({
        documentId: file.replace(/\.md$/, ""),
        file: `policies/${set}/${file}`,
        contentHash: createHash("sha256").update(text).digest("hex"),
        document: splitIntoPassages(text),
      });
    } catch (error) {
      throw new Error(`policies/${set}/${file}: ${(error as Error).message}`);
    }
  }
  return documents;
}

export interface CompanyLoadResult {
  documents: StoreResult[];
  products: number;
}

// Loads one set into one company, in ONE transaction with that company set,
// so row-level security applies to the owner's script as it does to the
// Worker, and a failure part-way leaves the company's previous policies as
// they were. Documents in the company that aren't in the set are left alone
// (an admin may have added them with add_policy_document).
export async function loadCompanyPolicies(
  client: ClientBase,
  orgId: string,
  set: PolicySet,
  embedder: Embedder,
  options: { descriptionsFrom?: string } = {},
): Promise<CompanyLoadResult> {
  const documents = await readPolicySet(set);
  const query = async <R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => (await client.query<R>(text, values)).rows;
  await client.query("BEGIN");
  try {
    // A company seeded before step 8 has products without descriptions: copy
    // them from the demo company it was seeded from, matched by product name.
    // Read as the demo company, then write as this one, as the seed does; a
    // description someone already wrote is kept.
    if (options.descriptionsFrom) {
      await setTenant(client, options.descriptionsFrom);
      const described = await query<{ name: string; description: string }>(
        "SELECT name, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
        [options.descriptionsFrom],
      );
      await setTenant(client, orgId);
      await query(
        `UPDATE products AS p SET description = r.description
         FROM json_to_recordset($2::json) AS r(name text, description text)
         WHERE p.org_id = $1 AND p.name = r.name AND p.description IS NULL`,
        [orgId, JSON.stringify(described)],
      );
    }
    await setTenant(client, orgId);
    const [company] = await query("SELECT 1 FROM companies WHERE org_id = $1", [orgId]);
    if (!company) {
      throw new Error(`Company ${orgId} has no data in this database. Seed it first (npm run db:seed:<branch> -- --org ${orgId}), or check --binding.`);
    }
    const stored: StoreResult[] = [];
    for (const document of documents) stored.push(await storePolicyDocument(query, orgId, document, embedder));
    const products = await embedProductDescriptions(query, orgId, embedder);
    await client.query("COMMIT");
    return { documents: stored, products };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
