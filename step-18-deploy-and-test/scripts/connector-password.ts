// Gives the connector role (stockroom_app, made by migration 0005) a first,
// throwaway password on one Neon branch, so that you can then press "Reset
// password" for it in the Neon console.
//
//   npm run db:connector:prime:dev      on the step-08-dev branch
//   npm run db:connector:prime:staging     on step-18-staging (learn-mcp-2)
//   npm run db:connector:prime:production  on step-18-production (learn-mcp-2)
//
// Why two steps: Neon's console can only reset the password of a role that
// already has one, and a password set with SQL is kept in the database's
// statement statistics (pg_stat_statements). So this script sets a random
// password that nobody ever sees: it is never printed, saved or returned, and
// the console reset replaces it at once. The password you then use is one
// Neon generated, which never went through SQL.
//
// Runs as the owner role, from the owner's connection string in .env.
import { randomBytes } from "node:crypto";
import { newClient } from "../src/db.ts";
import { checkNeonBranch } from "./neon-branch.ts";
import { describeTarget, readDatabaseUrl, type DatabaseUrlName } from "./env.ts";
import { MigrationError } from "./migrator.ts";

const ROLE = "stockroom_app";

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
  try {
    const url = readDatabaseUrl(target.variable);
    console.log(`Neon branch ${target.branch}: ${describeTarget(url)}`);

    const client = newClient(url.toString(), "setting the connector's first password");
    await client.connect();
    try {
      // Inside the try, so a refused branch still closes the connection.
      await checkNeonBranch(client, targetName ?? "");
      const found = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [ROLE]);
      if (found.rowCount === 0) {
        throw new MigrationError(
          `There is no ${ROLE} role on this branch yet. Run the migrations on it first (npm run db:migrate:${targetName}).`,
        );
      }
      // 32 random bytes, about 256 bits: far above Neon's minimum strength.
      // ALTER ROLE can't take a $1 parameter, so format(%L) quotes the value
      // safely inside Postgres, and the statement is run from there.
      const throwaway = randomBytes(32).toString("base64url");
      const statement = await client.query<{ sql: string }>(
        "SELECT format('ALTER ROLE %I WITH PASSWORD %L', $1::text, $2::text) AS sql",
        [ROLE, throwaway],
      );
      await client.query(statement.rows[0]?.sql ?? "");
      console.log(
        `${ROLE} now has a throwaway password that nobody knows. Next, in the Neon console, open the ${target.branch} branch, find ${ROLE} under Roles, and press "Reset password" (NOTES.md has the steps).`,
      );
    } finally {
      await client.end();
    }
  } catch (error) {
    // Never print a raw error here: keep anything near the password out of
    // the terminal. Our own errors already say what to do.
    if (error instanceof MigrationError) console.error(error.message);
    else console.error(`Setting the password failed: ${error instanceof Error ? error.name : "unknown error"}.`);
    process.exitCode = 1;
  }
}
