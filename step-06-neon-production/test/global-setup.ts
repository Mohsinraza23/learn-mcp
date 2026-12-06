// Runs once, in Node, before any test file, and its returned function runs
// once after them all. It owns the run's Neon database: it creates an empty
// one on the dev branch, applies every migration in db/migrations to it (the
// same runner `npm run db:migrate:*` uses, so the tests prove the migrations
// work on an empty database), and drops it at the end.
import { newClient } from "../src/db.ts";
import { describeTarget, readDatabaseUrl } from "../scripts/env.ts";
import { readMigrationFiles } from "../scripts/migration-files.ts";
import { migrate } from "../scripts/migrator.ts";
import { isLeftoverTestDatabase, isTestDatabaseName, withDatabase } from "./test-database.ts";

export default async function setup(): Promise<() => Promise<void>> {
  const devUrl = readDatabaseUrl("DEV_DATABASE_URL");
  const name = process.env.LEARN_MCP_TEST_DATABASE;
  if (!name || !isTestDatabaseName(name)) throw new Error("vitest.config.ts did not pick a valid test database name.");
  refuseStep06Branch(devUrl);
  requireConnectorOnDevBranch(devUrl);

  // An admin connection to the dev branch's own database, used only to create
  // and drop test databases. Names are checked by isTestDatabaseName() before
  // they go into SQL, and quoted.
  const admin = newClient(devUrl.toString(), "creating the test database");
  await admin.connect();
  try {
    await dropLeftovers(admin);
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  console.log(`Test database: ${describeTarget(new URL(withDatabase(devUrl, name)))}`);

  const client = newClient(withDatabase(devUrl, name), "migrating the test database", { queryTimeoutMs: 0 });
  await client.connect();
  try {
    const { applied } = await migrate(client, await readMigrationFiles());
    console.log(`Applied ${applied.length} migration(s) to the test database.`);
  } finally {
    await client.end();
  }

  return async () => {
    const dropper = newClient(devUrl.toString(), "dropping the test database");
    await dropper.connect();
    try {
      await dropper.query(`DROP DATABASE IF EXISTS "${name}"`);
    } catch (error) {
      // Not worth failing a finished run over: the next run drops it.
      console.warn(`Could not drop test database ${name}; the next test run will drop it.`, error);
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
// at the same Neon endpoint, the dev string is probably the step-06 one pasted
// twice, and tests must never create databases on the branch being graded.
function refuseStep06Branch(devUrl: URL): void {
  let step06: URL;
  try {
    step06 = readDatabaseUrl("STEP06_DATABASE_URL");
  } catch {
    return; // Not filled in yet, so there is nothing to compare.
  }
  if (step06.hostname === devUrl.hostname) {
    throw new Error(
      "DEV_DATABASE_URL and STEP06_DATABASE_URL in .env point at the same Neon branch. Tests only run on the step-06-dev branch: copy its direct connection string into DEV_DATABASE_URL.",
    );
  }
}

// The connector string must be for the same branch as DEV_DATABASE_URL: the
// test database is created there, and the Worker under test connects to it as
// stockroom_app. A string from the step-06 branch (or anywhere else) is refused.
function requireConnectorOnDevBranch(devUrl: URL): void {
  const connector = readDatabaseUrl("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE");
  if (connector.hostname !== devUrl.hostname) {
    throw new Error(
      "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env is not for the step-06-dev branch (its host differs from DEV_DATABASE_URL's). Copy the step-06-dev stockroom_app direct connection string into it.",
    );
  }
  if (decodeURIComponent(connector.username) !== "stockroom_app") {
    throw new Error(
      "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env must sign in as stockroom_app, the connector role, not as the owner.",
    );
  }
}
