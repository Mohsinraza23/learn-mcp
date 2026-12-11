// Measures retrieval with the fixed question sets in evals/ (book lesson 19.16).
//
//   npm run eval:retrieval -- --target dev       bge-m3 on Workers AI, against the
//                                                step-08-dev branch (read only)
//   npm run eval:retrieval -- --target dev --test-embedder
//   npm run eval:retrieval -- --target ci        CI: a throwaway Postgres with
//                                                pgvector (CI_DATABASE_URL), set up
//                                                here, with the test embedder
//
// For each question it searches as the question's company, exactly as the
// tools do: one read-only transaction, signed in with the connector role's
// rights, with the company set for row-level security. It prints every result
// with its similarity, then:
//   policies  found in the top three (answerable questions whose rule is among
//             the results above the threshold) and correct abstentions;
//   products  found first, and correct abstentions;
// and fails (exit code 1) if any number is below the pass mark the question
// set records for the model in use. It also prints the threshold range that
// would separate the answers from the off-topic questions, to tune with.
//
// --codes adds the product-code experiment: search by meaning, by words and
// both merged (reciprocal rank fusion), for codes such as "A4" or "5kg".
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { QueryResultRow } from "pg";
import { neonDatabase, newClient, type Query, setTenant } from "../src/db.ts";
import { type Embedder, testEmbedder, workersAiRestEmbedder } from "../src/embeddings.ts";
import { readDatabaseUrl, readWorkersAiSetting } from "./env.ts";
import { readMigrationFiles } from "./migration-files.ts";
import { migrate } from "./migrator.ts";
import { DEMO_POLICY_SETS, loadCompanyPolicies } from "./policy-files.ts";
import { type AsCompany, codesExperiment, evalPolicies, evalProducts, type PolicySet, type ProductSet } from "./retrieval-eval.ts";

const EVALS = join(dirname(fileURLToPath(import.meta.url)), "..", "evals");


const args = process.argv.slice(2);
const target = args.includes("--target") ? args[args.indexOf("--target") + 1] : undefined;

async function main(): Promise<number> {
  if (target !== "dev" && target !== "ci") {
    console.error("Name where to measure: --target dev (step-08-dev) or --target ci (a throwaway Postgres in CI).");
    return 1;
  }
  const embedder: Embedder =
    target === "ci" || args.includes("--test-embedder")
      ? testEmbedder()
      : workersAiRestEmbedder(readWorkersAiSetting("WORKERS_AI_ACCOUNT_ID"), readWorkersAiSetting("WORKERS_AI_API_TOKEN"));
  const policies = JSON.parse(await readFile(join(EVALS, "retrieval.json"), "utf8")) as PolicySet;
  const products = JSON.parse(await readFile(join(EVALS, "products.json"), "utf8")) as ProductSet;

  const { asCompany, close } = target === "ci" ? await ciDatabase() : devDatabase();
  try {
    console.log(`Embedding model: ${embedder.model}\n`);
    const policyResult = await evalPolicies(policies, asCompany, embedder);
    const productResult = await evalProducts(products, asCompany, embedder);
    const failed = policyResult.failed || productResult.failed;
    if (args.includes("--codes")) await codesExperiment(products, asCompany, embedder);
    console.log(failed ? "\nFAIL: retrieval dropped below the pass mark." : "\nPASS");
    return failed ? 1 : 0;
  } finally {
    await close();
  }
}

// step-08-dev, as stockroom_app (the role the Worker uses), through the same
// forTenant() as the tools. Read only: the questions are embedded on the way.
function devDatabase(): { asCompany: AsCompany; close: () => Promise<void> } {
  const database = neonDatabase(readDatabaseUrl("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE").toString(), { queryTimeoutMs: 30_000 });
  return { asCompany: (orgId, work) => database.forTenant({ orgId }, work), close: async () => {} };
}

// CI: an empty Postgres with pgvector, owned by a superuser. Applies the
// migrations, loads the demo policies with the test embedder, then runs each
// search in a read-only transaction that switches to stockroom_app with SET
// LOCAL ROLE (no password needed), so row-level security applies as in
// production.
async function ciDatabase(): Promise<{ asCompany: AsCompany; close: () => Promise<void> }> {
  const url = process.env.CI_DATABASE_URL;
  if (!url) throw new Error("CI_DATABASE_URL is not set. It is set by .github/workflows/step-08-retrieval.yml (step 8's; steps 9 and 10 have no CI workflow of their own yet).");
  const client = newClient(url, "the retrieval eval in CI", { queryTimeoutMs: 0 });
  await client.connect();
  const { applied } = await migrate(client, await readMigrationFiles());
  console.log(`CI database: applied ${applied.length} migration(s).`);
  for (const [demo, set] of Object.entries(DEMO_POLICY_SETS)) await loadCompanyPolicies(client, demo, set, testEmbedder());
  const asCompany: AsCompany = async (orgId, work) => {
    await client.query("BEGIN READ ONLY");
    try {
      await client.query("SET LOCAL ROLE stockroom_app");
      await setTenant(client, orgId);
      const query = async <R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => (await client.query<R>(text, values)).rows;
      return await work(query);
    } finally {
      await client.query("ROLLBACK");
    }
  };
  return { asCompany, close: () => client.end() };
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
