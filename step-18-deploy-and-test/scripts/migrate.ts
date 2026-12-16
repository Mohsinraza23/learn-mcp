// Applies the SQL files in db/migrations, in order.
//
//   npm run db:migrate:dev          the shared database on the step-08-dev branch
//   npm run db:migrate:all:dev      the shared database, then every dedicated
//                                   tenant database (src/tenant-databases.ts)
//   npm run db:status:dev           what has run and what is pending; changes nothing
//   npm run db:status:all:dev
//   ...and the same with :staging and :production for their branches in learn-mcp-2.
//
// --all migrates the databases one at a time and stops at the first that
// fails, so no database is ever ahead of the shared one, and it prints where
// each one stands. Every tenant database gets the same numbered files, row-level
// security included (TENANCY.md, section 2).
//
// There is no default branch on purpose: you always name the one you mean.
// Runs in Node 24, which runs TypeScript directly (hence the .ts in imports).
import { newClient } from "../src/db.ts";
import { checkNeonBranch } from "./neon-branch.ts";
import { TENANT_DATABASES } from "../src/tenant-databases.ts";
import { d1Copy, d1Execute } from "./d1.ts";
import { describeTarget, readDatabaseUrl, withDatabase, type DatabaseUrlName } from "./env.ts";
import { readMigrationFiles } from "./migration-files.ts";
import { migrate, MigrationError, type MigrationFile } from "./migrator.ts";

const TARGETS: Record<string, { variable: DatabaseUrlName; branch: string }> = {
  dev: { variable: "DEV_DATABASE_URL", branch: "step-08-dev" },
  staging: { variable: "STAGING_DATABASE_URL", branch: "step-18-staging" },
  production: { variable: "PRODUCTION_DATABASE_URL", branch: "step-18-production" },
};

const args = process.argv.slice(2);
const targetName = args[args.indexOf("--target") + 1];
const statusOnly = args.includes("--status");
const all = args.includes("--all");
const target = args.includes("--target") && targetName ? TARGETS[targetName] : undefined;

if (!target) {
  console.error(`Name the branch to migrate: --target ${Object.keys(TARGETS).join(" or --target ")}`);
  process.exitCode = 1;
} else {
  try {
    const shared = readDatabaseUrl(target.variable);
    const files = await readMigrationFiles();
    console.log(`Neon branch ${target.branch}. ${files.length} migration file(s) in db/migrations.`);

    // The shared database first, then each dedicated one.
    await migrateOne("shared", new URL(shared), files);
    if (all) {
      for (const { binding, database } of TENANT_DATABASES) {
        await migrateOne(binding, new URL(withDatabase(shared, database)), files);
      }
      checkTenantsRows();
    }
  } catch (error) {
    // Our own errors say what to do, so only their message is shown. Anything
    // else (a wrong password, an unreachable host) is shown in full.
    console.error(error instanceof MigrationError ? error.message : error);
    process.exitCode = 1;
  }
}

async function migrateOne(label: string, url: URL, files: MigrationFile[]): Promise<void> {
  console.log(`\n${label}: ${describeTarget(url)}`);
  // No query time limit: a migration on real data may take a while.
  const client = newClient(url.toString(), "migrations", { queryTimeoutMs: 0 });
  try {
    await client.connect();
    await checkNeonBranch(client, targetName ?? "");
  } catch (error) {
    if ((error as { code?: string }).code === "3D000") {
      throw new MigrationError(
        `${label}: the database doesn't exist on this branch yet. Create it with npm run db:tenant-dbs:create:${targetName}, then run this again.`,
      );
    }
    throw error;
  }
  try {
    const result = await migrate(client, files, { statusOnly });
    for (const name of result.alreadyApplied) console.log(`  already applied  ${name}`);
    for (const name of result.applied) console.log(`  applied          ${name}`);
    for (const name of result.pending) console.log(`  pending          ${name}`);
    if (statusOnly) console.log(`  ${result.pending.length} pending. Nothing was changed.`);
    else console.log(result.applied.length === 0 ? "  Already up to date." : `  Applied ${result.applied.length} migration(s).`);
  } finally {
    await client.end();
  }
}

// Every database a tenants row names must be one this script migrates, or an
// enterprise company could sit on a database that missed a migration. The
// tenants registry lives in D1 (migrations/0002_tenants.sql): the local copy
// for --target dev, the remote one for --target staging or production. Only read here.
function checkTenantsRows(): void {
  const copy = d1Copy(targetName ?? "");
  const rows = d1Execute<{ binding: string; companies: number }>(
    copy,
    'SELECT "database_binding" AS binding, count(*) AS companies FROM "tenants" WHERE "database_binding" IS NOT NULL GROUP BY 1 ORDER BY 1',
  );
  const known = new Set<string>(TENANT_DATABASES.map((d) => d.binding));
  const unknown = rows.filter((r) => !known.has(r.binding));
  console.log(`\ntenants (${copy} D1): ${rows.reduce((n, r) => n + r.companies, 0)} company(ies) on a dedicated database.`);
  if (unknown.length > 0) {
    throw new MigrationError(
      `D1's tenants table names database binding(s) not in src/tenant-databases.ts: ${unknown.map((r) => r.binding).join(", ")}. Add them there so they are migrated too.`,
    );
  }
}
