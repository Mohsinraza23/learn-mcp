// Applies the SQL files in db/migrations to one Neon branch, in order.
//
//   npm run db:migrate:dev      apply pending migrations to the step-06-dev branch
//   npm run db:migrate:step06   apply pending migrations to the step-06 branch
//   npm run db:status:dev       list what has run and what is pending, change nothing
//   npm run db:status:step06
//
// There is no default branch on purpose: you always name the one you mean.
// Runs in Node 24, which runs TypeScript directly (hence the .ts in imports).
import { newClient } from "../src/db.ts";
import { describeTarget, readDatabaseUrl, type DatabaseUrlName } from "./env.ts";
import { readMigrationFiles } from "./migration-files.ts";
import { migrate, MigrationError } from "./migrator.ts";

const TARGETS: Record<string, { variable: DatabaseUrlName; branch: string }> = {
  dev: { variable: "DEV_DATABASE_URL", branch: "step-06-dev" },
  step06: { variable: "STEP06_DATABASE_URL", branch: "step-06" },
};

const args = process.argv.slice(2);
const targetName = args[args.indexOf("--target") + 1];
const statusOnly = args.includes("--status");
const target = args.includes("--target") && targetName ? TARGETS[targetName] : undefined;

if (!target) {
  console.error(`Name the branch to migrate: --target ${Object.keys(TARGETS).join(" or --target ")}`);
  process.exitCode = 1;
} else {
  try {
    const url = readDatabaseUrl(target.variable);
    const files = await readMigrationFiles();
    console.log(`Neon branch ${target.branch}: ${describeTarget(url)}`);
    console.log(`${files.length} migration file(s) in db/migrations.`);

    // No query time limit: a migration on real data may take a while.
    const client = newClient(url.toString(), "migrations", { queryTimeoutMs: 0 });
    await client.connect();
    try {
      const result = await migrate(client, files, { statusOnly });
      for (const name of result.alreadyApplied) console.log(`  already applied  ${name}`);
      for (const name of result.applied) console.log(`  applied          ${name}`);
      for (const name of result.pending) console.log(`  pending          ${name}`);
      if (statusOnly) console.log(`${result.pending.length} pending. Nothing was changed.`);
      else console.log(result.applied.length === 0 ? "Already up to date." : `Applied ${result.applied.length} migration(s).`);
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
