// Applies the D1 migrations in ./migrations (Better Auth's tables and the
// tenants registry) to one environment's sign-in database.
//
//   npm run auth:migrate:dev          the local copy npm run dev and the scripts use
//   npm run auth:migrate:staging      learn-mcp-step-21-staging-auth (remote)
//   npm run auth:migrate:production   learn-mcp-step-21-auth (remote)
//
// cf takes a database ID, not a name, and writes to the REMOTE database unless
// --local is given, so both come from environments.ts here, not from memory.
// cf is run with Node directly (no shell).
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENVIRONMENTS } from "../environments.ts";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CF = join(STEP_DIR, "node_modules", "cf", "bin", "cf");
const args = process.argv.slice(2);
const target = args[args.indexOf("--target") + 1];

if (target !== "dev" && target !== "staging" && target !== "production") {
  console.error("Name the environment: --target dev, --target staging or --target production");
  process.exitCode = 1;
} else {
  const environment = ENVIRONMENTS[target];
  const id = environment.authDb.id;
  if (!id) {
    console.error(`The ${target} D1 sign-in database isn't created yet (environments.ts, authDb.id).`);
    process.exitCode = 1;
  } else {
    console.log(`D1 migrations for ${environment.authDb.name} (${target === "dev" ? "local copy" : "remote"}).`);
    const command = [CF, "d1", "migrations", "apply", id, "--dir", "migrations", ...(target === "dev" ? ["--local"] : [])];
    const result = spawnSync(process.execPath, command, { cwd: STEP_DIR, stdio: "inherit" });
    process.exitCode = result.status ?? 1;
  }
}
