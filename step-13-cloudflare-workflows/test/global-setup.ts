// Runs once, in Node, before any test file, and its returned function runs
// once after them all. It owns the run's two Neon databases on the dev branch:
//   <name>      the shared database (the HYPERDRIVE binding in tests)
//   <name>_ent  an enterprise company's own database (TENANT_DB_ENTERPRISE)
// It creates both empty, applies every migration in db/migrations to each (the
// same runner `npm run db:migrate:*` uses, so the tests prove the migrations
// work on an empty database, and that every tenant database gets them all),
// and drops both at the end.
import { newClient } from "../src/db.ts";
import { describeTarget, readDatabaseUrl } from "../scripts/env.ts";
import { readMigrationFiles } from "../scripts/migration-files.ts";
import { migrate } from "../scripts/migrator.ts";
import { DEMO_POLICY_SETS, loadCompanyPolicies } from "../scripts/policy-files.ts";
import { testEmbedder } from "../src/embeddings.ts";
import { enterpriseTestDatabaseName, isLeftoverTestDatabase, isTestDatabaseName, withDatabase } from "./test-database.ts";

export default async function setup(): Promise<() => Promise<void>> {
  const devUrl = readDatabaseUrl("DEV_DATABASE_URL");
  const name = process.env.LEARN_MCP_TEST_DATABASE;
  if (!name || !isTestDatabaseName(name)) throw new Error("vitest.config.ts did not pick a valid test database name.");
  const names = [name, enterpriseTestDatabaseName(name)];
  refuseStep13Branch(devUrl);
  requireConnectorOnDevBranch(devUrl);

  // An admin connection to the dev branch's own database, used only to create
  // and drop test databases. Names are checked by isTestDatabaseName() before
  // they go into SQL, and quoted.
  const admin = newClient(devUrl.toString(), "creating the test databases");
  await admin.connect();
  try {
    await dropLeftovers(admin);
    for (const each of names) await admin.query(`CREATE DATABASE "${each}"`);
  } finally {
    await admin.end();
  }

  const files = await readMigrationFiles();
  for (const each of names) {
    console.log(`Test database: ${describeTarget(new URL(withDatabase(devUrl, each)))}`);
    const client = newClient(withDatabase(devUrl, each), "migrating a test database", { queryTimeoutMs: 0 });
    await client.connect();
    try {
      const { applied } = await migrate(client, files);
      console.log(`Applied ${applied.length} migration(s) to ${each}.`);
      // The demo companies' sales policies, embedded with the test embedder
      // (no network), as `npm run embed -- --test-embedder` would. The tests'
      // companies are copies of the demo companies, so they get them too.
      for (const [demo, set] of Object.entries(DEMO_POLICY_SETS)) await loadCompanyPolicies(client, demo, set, testEmbedder());
    } finally {
      await client.end();
    }
  }

  return async () => {
    const dropper = newClient(devUrl.toString(), "dropping the test databases");
    await dropper.connect();
    try {
      for (const each of names) {
        await dropper.query(`DROP DATABASE IF EXISTS "${each}"`).catch((error: unknown) => {
          // Not worth failing a finished run over: the next run drops it.
          console.warn(`Could not drop test database ${each}; the next test run will drop it.`, error);
        });
      }
    } finally {
      await dropper.end();
    }
  };
}

// Databases left behind by runs that crashed more than an hour ago.
async function dropLeftovers(admin: ReturnType<typeof newClient>): Promise<void> {
  const { rows } = await admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE 'test\\_%'");
  for (const { datname } of rows) {
    if (!isTestDatabaseName(datname) || !isLeftoverTestDatabase(datname)) continue;
    await admin.query(`DROP DATABASE IF EXISTS "${datname}"`).catch((error: unknown) => {
      console.warn(`Could not drop leftover test database ${datname}.`, error);
    });
  }
}

// A second guard on top of using DEV_DATABASE_URL: if .env points both names
// at the same Neon endpoint, the dev string is probably the production (step-10 branch) one pasted
// twice, and tests must never create databases on the branch being graded.
function refuseStep13Branch(devUrl: URL): void {
  let step13: URL;
  try {
    step13 = readDatabaseUrl("STEP13_DATABASE_URL");
  } catch {
    return; // Not filled in yet, so there is nothing to compare.
  }
  if (step13.hostname === devUrl.hostname) {
    throw new Error(
      "DEV_DATABASE_URL and STEP13_DATABASE_URL in .env point at the same Neon branch. Tests only run on the step-08-dev branch: copy its direct connection string into DEV_DATABASE_URL.",
    );
  }
}

// The connector string must be for the same branch as DEV_DATABASE_URL: the
// test database is created there, and the Worker under test connects to it as
// stockroom_app. A string from the step-10 branch (or anywhere else) is refused.
function requireConnectorOnDevBranch(devUrl: URL): void {
  const connector = readDatabaseUrl("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE");
  if (connector.hostname !== devUrl.hostname) {
    throw new Error(
      "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env is not for the step-08-dev branch (its host differs from DEV_DATABASE_URL's). Copy the step-08-dev stockroom_app direct connection string into it.",
    );
  }
  if (decodeURIComponent(connector.username) !== "stockroom_app") {
    throw new Error(
      "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env must sign in as stockroom_app, the connector role, not as the owner.",
    );
  }
}
