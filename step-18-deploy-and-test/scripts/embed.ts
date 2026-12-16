// Splits the sample sales policies into one passage per rule, embeds them, and
// loads them, with the product descriptions' embeddings, for each company.
//
//   npm run embed:dev                 both demo companies, in the shared database
//                                     and in every dedicated tenant database
//   npm run embed:dev -- --org <ID> --from harbor|cedar [--binding TENANT_DB_ENTERPRISE]
//                                     one real company (seeded before step 8),
//                                     in the database its tier uses
//   npm run embed:staging ...         the same on step-18-staging, before you deploy
//   npm run embed:production ...      the same on step-18-production
//   add --test-embedder               embed with the test embedder: no network
//
// It calls bge-m3 on Workers AI through the REST API with WORKERS_AI_ACCOUNT_ID
// and WORKERS_AI_API_TOKEN from the git-ignored .env, and writes as the owner
// role in a transaction per company with that company set (row-level
// security applies, as in the seed). Unchanged documents are skipped, so it is
// safe and cheap to run again. Like the migrations, there is no default
// branch: you always name the one you mean.
import { newClient } from "../src/db.ts";
import { checkNeonBranch } from "./neon-branch.ts";
import { type Embedder, testEmbedder, workersAiRestEmbedder } from "../src/embeddings.ts";
import { TENANT_DATABASES } from "../src/tenant-databases.ts";
import { describeTarget, readDatabaseUrl, readWorkersAiSetting, withDatabase, type DatabaseUrlName } from "./env.ts";
import { MigrationError } from "./migrator.ts";
import { DEMO_POLICY_SETS, loadCompanyPolicies, POLICY_SETS, type PolicySet } from "./policy-files.ts";

const TARGETS: Record<string, { variable: DatabaseUrlName; branch: string }> = {
  dev: { variable: "DEV_DATABASE_URL", branch: "step-08-dev" },
  staging: { variable: "STAGING_DATABASE_URL", branch: "step-18-staging" },
  production: { variable: "PRODUCTION_DATABASE_URL", branch: "step-18-production" },
};
const FROM: Record<string, { set: PolicySet; demo: string }> = {
  harbor: { set: "harbor", demo: "demo-harbor-supply" },
  cedar: { set: "cedar", demo: "demo-cedar-grocers" },
};

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const target = TARGETS[option("--target") ?? ""];
const orgId = option("--org");
const from = FROM[option("--from") ?? ""];
const bindingName = option("--binding");
const dedicated = bindingName === undefined ? undefined : TENANT_DATABASES.find((d) => d.binding === bindingName);

// One company in one database.
interface Job {
  label: string;
  url: string;
  orgId: string;
  set: PolicySet;
  descriptionsFrom?: string;
}

function plan(shared: URL): Job[] {
  if (orgId !== undefined) {
    if (!from) throw new MigrationError(`With --org, say which policies it gets: --from ${Object.keys(FROM).join(" or --from ")}.`);
    if (orgId.startsWith("demo-")) throw new MigrationError("Run without --org to load the demo companies.");
    const url = dedicated ? withDatabase(shared, dedicated.database) : shared.toString();
    return [{ label: dedicated?.binding ?? "shared", url, orgId, set: from.set, descriptionsFrom: from.demo }];
  }
  // The migrations put both demo companies in every tenant database.
  const databases = [{ label: "shared", url: shared.toString() }, ...TENANT_DATABASES.map((d) => ({ label: d.binding, url: withDatabase(shared, d.database) }))];
  return databases.flatMap(({ label, url }) => Object.entries(DEMO_POLICY_SETS).map(([demo, set]) => ({ label, url, orgId: demo, set })));
}

function chooseEmbedder(): Embedder {
  if (args.includes("--test-embedder")) return testEmbedder();
  return workersAiRestEmbedder(readWorkersAiSetting("WORKERS_AI_ACCOUNT_ID"), readWorkersAiSetting("WORKERS_AI_API_TOKEN"));
}

if (!target) {
  console.error(`Name the branch: --target ${Object.keys(TARGETS).join(" or --target ")}`);
  process.exitCode = 1;
} else if (bindingName !== undefined && !dedicated) {
  console.error(`--binding must be one of: ${TENANT_DATABASES.map((d) => d.binding).join(", ")} (src/tenant-databases.ts).`);
  process.exitCode = 1;
} else {
  try {
    const jobs = plan(readDatabaseUrl(target.variable));
    const embedder = chooseEmbedder();
    console.log(`Neon branch ${target.branch}. Embedding with ${embedder.model}. Policy sets: ${POLICY_SETS.join(", ")}.`);
    for (const job of jobs) {
      console.log(`\n${job.label}: ${describeTarget(new URL(job.url))}, company ${job.orgId} (policies/${job.set})`);
      const client = newClient(job.url, "loading policies", { queryTimeoutMs: 60_000 });
      await client.connect();
      try {
        // Inside the try, so a refused branch still closes the connection.
        await checkNeonBranch(client, option("--target") ?? "");
        const result = await loadCompanyPolicies(client, job.orgId, job.set, embedder, { descriptionsFrom: job.descriptionsFrom });
        for (const d of result.documents) {
          console.log(`  ${d.changed ? "embedded " : "unchanged"}  ${d.documentId} (${d.passages} passage(s))`);
        }
        console.log(`  products: ${result.products} description(s) embedded`);
      } finally {
        await client.end();
      }
    }
  } catch (error) {
    console.error(error instanceof Error && !("code" in error) ? error.message : error);
    process.exitCode = 1;
  }
}
