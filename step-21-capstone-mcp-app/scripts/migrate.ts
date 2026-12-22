// Applies the SQL files in db/migrations, in order, to one environment's
// inventory database (environments.ts, neonBranch and neonDatabase).
//
//   npm run db:migrate:dev          inventory_dev on step-08-dev
//   npm run db:migrate:staging      inventory on step-21-staging (learn-mcp-2)
//   npm run db:migrate:production   inventory on step-21-production (learn-mcp-2)
//   npm run db:status:<target>      what has run and what is pending; changes nothing
//
// The .env owner string may name the branch's default database: this script
// points it at the inventory database itself. That database must exist (create
// it once, empty, in the Neon console).
//
// There is no default target on purpose: you always name the one you mean.
// Runs in Node 24, which runs TypeScript directly (hence the .ts in imports).
// (Step 20's --all, for the enterprise tier's databases, went with that tier.)
import { ENVIRONMENTS, type EnvironmentName } from "../environments.ts";
import { newClient } from "../src/db.ts";
import { checkNeonBranch } from "./neon-branch.ts";
import { describeTarget, readDatabaseUrl, withDatabase } from "./env.ts";
import { readMigrationFiles } from "./migration-files.ts";
import { migrate, MigrationError } from "./migrator.ts";

const args = process.argv.slice(2);
const targetName = args[args.indexOf("--target") + 1];
const statusOnly = args.includes("--status");
const target = args.includes("--target") && targetName && Object.hasOwn(ENVIRONMENTS, targetName) ? ENVIRONMENTS[targetName as EnvironmentName] : undefined;

if (!target) {
  console.error(`Name the environment to migrate: --target ${Object.keys(ENVIRONMENTS).join(" or --target ")}`);
  process.exitCode = 1;
} else {
  try {
    const url = new URL(withDatabase(readDatabaseUrl(target.databaseUrlVariable), target.neonDatabase));
    const files = await readMigrationFiles();
    console.log(`Neon branch ${target.neonBranch}, database ${target.neonDatabase}. ${files.length} migration file(s) in db/migrations.`);
    console.log(describeTarget(url));
    // No query time limit: a migration on real data may take a while.
    const client = newClient(url.toString(), "migrations", { queryTimeoutMs: 0 });
    try {
      await client.connect();
    } catch (error) {
      if ((error as { code?: string }).code === "3D000") {
        throw new MigrationError(`The database ${target.neonDatabase} doesn't exist on ${target.neonBranch} yet. Create it, empty, in the Neon console, then run this again.`);
      }
      throw error;
    }
    try {
      await checkNeonBranch(client, target.name);
      const result = await migrate(client, files, { statusOnly });
      for (const name of result.alreadyApplied) console.log(`  already applied  ${name}`);
      for (const name of result.applied) console.log(`  applied          ${name}`);
      for (const name of result.pending) console.log(`  pending          ${name}`);
      if (statusOnly) console.log(`  ${result.pending.length} pending. Nothing was changed.`);
      else console.log(result.applied.length === 0 ? "  Already up to date." : `  Applied ${result.applied.length} migration(s).`);
    } finally {
      await client.end();
    }
  } catch (error) {
    // Our own errors say what to do, so only their message is shown. Anything
    // else (a wrong password, an unreachable host) is shown in full.
    console.error(error instanceof MigrationError ? error.message : error);
    process.exitCode = 1;
  }
}
