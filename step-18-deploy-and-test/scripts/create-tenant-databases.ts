// Creates each dedicated tenant database in src/tenant-databases.ts that
// doesn't exist yet on the branch, as the owner role. Then run
// npm run db:migrate:all:<branch> to give it every migration.
//
//   npm run db:tenant-dbs:create:dev      on the step-08-dev branch
//   npm run db:tenant-dbs:create:staging     on step-18-staging (learn-mcp-2)
//   npm run db:tenant-dbs:create:production  on step-18-production (learn-mcp-2)
//
// On the free plan an enterprise company's database is a second database on
// the same Neon branch. In production it should be the database of the
// company's own Neon project (TENANCY.md, section 2): then create it there,
// and this script is not used for it.
//
// It only ever creates; it never drops a database.
import { newClient } from "../src/db.ts";
import { checkNeonBranch } from "./neon-branch.ts";
import { DATABASE_NAME, TENANT_DATABASES } from "../src/tenant-databases.ts";
import { describeTarget, readDatabaseUrl, type DatabaseUrlName } from "./env.ts";

const TARGETS: Record<string, { variable: DatabaseUrlName; branch: string }> = {
  dev: { variable: "DEV_DATABASE_URL", branch: "step-08-dev" },
  staging: { variable: "STAGING_DATABASE_URL", branch: "step-18-staging" },
  production: { variable: "PRODUCTION_DATABASE_URL", branch: "step-18-production" },
};

const args = process.argv.slice(2);
const targetName = args[args.indexOf("--target") + 1];
const target = args.includes("--target") && targetName ? TARGETS[targetName] : undefined;

if (!target) {
  console.error(`Name the branch: --target ${Object.keys(TARGETS).join(" or --target ")}`);
  process.exitCode = 1;
} else {
  const url = readDatabaseUrl(target.variable);
  console.log(`Neon branch ${target.branch}: connecting to ${describeTarget(url)}`);
  const client = newClient(url.toString(), "creating tenant databases");
  await client.connect();
  try {
    // Inside the try, so a refused branch still closes the connection.
    await checkNeonBranch(client, targetName ?? "");
    for (const { binding, database } of TENANT_DATABASES) {
      // A database name can't be a query parameter, so it is checked first.
      if (!DATABASE_NAME.test(database)) throw new Error(`${database} is not a safe database name.`);
      const { rows } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
      if (rows.length > 0) {
        console.log(`  ${binding}: database "${database}" already exists.`);
        continue;
      }
      await client.query(`CREATE DATABASE "${database}"`);
      console.log(`  ${binding}: created database "${database}". Now run npm run db:migrate:all:${targetName}.`);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
