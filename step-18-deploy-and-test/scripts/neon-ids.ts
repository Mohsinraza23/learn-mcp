// Prints the Neon project and branch IDs that a target's .env string reaches,
// for pinning in environments.ts (scripts/neon-branch.ts). Reads only; prints
// no host, user or password.
//
//   npm run neon:ids -- --target staging
//   npm run neon:ids -- --target production
//
// Refuses a string that reaches the first project (the one step-08-dev is in),
// or the same branch as the other environment's string.
import { ENVIRONMENTS } from "../environments.ts";
import { newClient } from "../src/db.ts";
import { readDatabaseUrl } from "./env.ts";
import { neonIds, type NeonIds } from "./neon-branch.ts";

const args = process.argv.slice(2);
const target = args[args.indexOf("--target") + 1];

async function idsOf(variable: "DEV_DATABASE_URL" | "STAGING_DATABASE_URL" | "PRODUCTION_DATABASE_URL"): Promise<NeonIds> {
  const client = newClient(readDatabaseUrl(variable).toString(), "reading Neon IDs");
  await client.connect();
  try {
    return await neonIds(client);
  } finally {
    await client.end();
  }
}

if (target !== "staging" && target !== "production") {
  console.error("Name the target: --target staging or --target production");
  process.exitCode = 1;
} else {
  try {
    const environment = ENVIRONMENTS[target];
    const other = ENVIRONMENTS[target === "staging" ? "production" : "staging"];
    const ids = await idsOf(environment.databaseUrlVariable);
    const dev = await idsOf("DEV_DATABASE_URL");
    if (ids.projectId === dev.projectId) {
      throw new Error(`${environment.databaseUrlVariable} reaches the first Neon project (the one step-08-dev is in), not learn-mcp-2.`);
    }
    if (other.neon && ids.branchId === other.neon.branchId) {
      throw new Error(`${environment.databaseUrlVariable} reaches the ${other.neonBranch} branch, which ${other.name} already uses.`);
    }
    console.log(`${environment.neonBranch}: projectId "${ids.projectId}", branchId "${ids.branchId}"`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
