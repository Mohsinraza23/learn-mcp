// Gives the connector role (stockroom_app, made by migration 0001) a first,
// throwaway password on one Neon branch, so that you can then press "Reset
// password" for it in the Neon console.
//
//   npm run db:connector:prime:dev          on the step-08-dev branch
//   npm run db:connector:prime:staging      on step-21-staging
//   npm run db:connector:prime:production   on step-21-production
//
// Step 21's staging and production branches are its own (no other step's
// Hyperdrive uses them), so they may get new passwords. Dev's step-08-dev is
// shared with earlier steps' local runs: prime it only if its stockroom_app
// has no password yet.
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
import { ENVIRONMENTS, type EnvironmentName } from "../environments.ts";
import { describeTarget, readDatabaseUrl, withDatabase } from "./env.ts";
import { MigrationError } from "./migrator.ts";

const ROLE = "stockroom_app";

const args = process.argv.slice(2);
const targetName = args[args.indexOf("--target") + 1];
const target = args.includes("--target") && targetName && Object.hasOwn(ENVIRONMENTS, targetName) ? ENVIRONMENTS[targetName as EnvironmentName] : undefined;

if (!target) {
  console.error(`Name the branch: --target ${Object.keys(ENVIRONMENTS).join(" or --target ")}`);
  process.exitCode = 1;
} else {
  try {
    // A role belongs to the whole branch; the inventory database is where its
    // grants are, so connect there.
    const url = new URL(withDatabase(readDatabaseUrl(target.databaseUrlVariable), target.neonDatabase));
    console.log(`Neon branch ${target.neonBranch}: ${describeTarget(url)}`);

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
        `${ROLE} now has a throwaway password that nobody knows. Next, in the Neon console, open the ${target.neonBranch} branch, find ${ROLE} under Roles, and press "Reset password" (NOTES.md has the steps).`,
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
