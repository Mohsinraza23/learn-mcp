// Runs one SQL statement on the sign-in database (D1, binding AUTH_DB) through
// Wrangler, for the operator scripts that run in Node. Which copy of D1 follows
// the branch the script was given, so the Worker that reads it sees the change:
//   --target dev     the local D1 that `npm run dev` uses (it talks to step-08-dev)
//   --target step12  the remote D1 that the deployed Worker uses (learn-mcp-step-12-auth)
//
// Wrangler is run with Node directly (no shell), so nothing in the SQL is ever
// read by a shell. Callers still check every value they put into the SQL.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MigrationError } from "./migrator.ts";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER = join(STEP_DIR, "node_modules", "wrangler", "bin", "wrangler.js");

export type D1Copy = "local" | "remote";

export function d1Copy(target: string): D1Copy {
  return target === "step12" ? "remote" : "local";
}

export function d1Execute<Row>(copy: D1Copy, sql: string): Row[] {
  const result = spawnSync(process.execPath, [WRANGLER, "d1", "execute", "AUTH_DB", `--${copy}`, "--json", "--command", sql], {
    cwd: STEP_DIR,
    encoding: "utf8",
  });
  const output = `${result.stdout ?? ""}`;
  const start = output.indexOf("[");
  if (result.status !== 0 || start === -1) {
    const said = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    const hint = /no such table: (tenants|member)/.test(said)
      ? ` The ${copy} sign-in database is missing a migration: run npm run auth:migrate:${copy === "local" ? "dev" : "step12"} first.`
      : "";
    throw new MigrationError(`The ${copy} D1 sign-in database refused the query.${hint}\nWrangler said: ${said}`);
  }
  const parsed = JSON.parse(output.slice(start)) as { results?: Row[] }[];
  return parsed.flatMap((statement) => statement.results ?? []);
}

// A value safe to put inside single quotes in SQL: checked against a strict
// pattern first, so it can't contain a quote.
export function sqlText(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value)) throw new MigrationError(`${value} is not a valid ${what}.`);
  return `'${value}'`;
}

// Better Auth's organization IDs are random letters and digits.
export const ORG_ID = /^[A-Za-z0-9_-]{1,200}$/;
