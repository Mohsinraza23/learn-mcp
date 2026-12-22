// Runs one SQL statement on the sign-in database (D1, binding AUTH_DB) through
// the Cloudflare CLI, for the operator scripts that run in Node. Which copy of D1
// follows the target the script was given, so the Worker that reads it sees the change:
//   --target dev         the local D1 that `npm run dev` uses (it talks to step-08-dev)
//   --target staging     learn-mcp-step-21-staging-auth, the staging Worker's
//   --target production  learn-mcp-step-21-auth, the production Worker's
//
// `cf d1 raw`, not `cf d1 query`: only raw has a local copy (--local). cf takes
// the database ID, not the binding name, so it comes from environments.ts.
//
// cf is run with Node directly (no shell), so nothing in the SQL is ever
// read by a shell. Callers still check every value they put into the SQL.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENVIRONMENTS } from "../environments.ts";
import { MigrationError } from "./migrator.ts";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CF = join(STEP_DIR, "node_modules", "cf", "bin", "cf");

// "local" is dev's copy on this computer; staging and production are remote.
export type D1Copy = "local" | "staging" | "production";

export function d1Copy(target: string): D1Copy {
  if (target === "dev") return "local";
  if (target === "staging" || target === "production") return target;
  throw new MigrationError(`Unknown target ${target}: use dev, staging or production.`);
}

// The database ID for a remote copy, or a clear error if it isn't created yet.
function remoteId(copy: "staging" | "production"): string {
  const id = ENVIRONMENTS[copy].authDb.id;
  if (!id) throw new MigrationError(`The ${copy} D1 sign-in database isn't created yet (environments.ts, authDb.id).`);
  return id;
}

// What `cf d1 raw` prints: one entry per statement, each with its columns and
// rows as arrays. Turned into one object per row, as the callers expect.
type RawResult = { success: boolean; results?: { columns: string[]; rows: unknown[][] } };

export function d1Execute<Row>(copy: D1Copy, sql: string): Row[] {
  // Dev's ID is local-only (environments.ts), so it only names the local copy.
  const args = copy === "local" ? [CF, "d1", "raw", ENVIRONMENTS.dev.authDb.id ?? "", "--local", "--sql", sql] : [CF, "d1", "raw", remoteId(copy), "--sql", sql];
  const result = spawnSync(process.execPath, args, { cwd: STEP_DIR, encoding: "utf8" });
  const output = `${result.stdout ?? ""}`;
  const start = output.indexOf("[");
  if (result.status !== 0 || start === -1) {
    const said = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    const hint = /no such table: (tenants|member)/.test(said)
      ? ` The ${copy} sign-in database is missing a migration: run npm run auth:migrate:${copy === "local" ? "dev" : copy} first.`
      : "";
    throw new MigrationError(`The ${copy} D1 sign-in database refused the query.${hint}\nThe Cloudflare CLI said: ${said}`);
  }
  const parsed = JSON.parse(output.slice(start)) as RawResult[];
  return parsed.flatMap(({ results }) => {
    if (!results) return [];
    return results.rows.map((row) => Object.fromEntries(results.columns.map((column, i) => [column, row[i]])) as Row);
  });
}

// A value safe to put inside single quotes in SQL: checked against a strict
// pattern first, so it can't contain a quote.
export function sqlText(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value)) throw new MigrationError(`${value} is not a valid ${what}.`);
  return `'${value}'`;
}

// Better Auth's organization IDs are random letters and digits.
export const ORG_ID = /^[A-Za-z0-9_-]{1,200}$/;
