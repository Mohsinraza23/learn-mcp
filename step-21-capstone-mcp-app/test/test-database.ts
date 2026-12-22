// Names for the throwaway databases test runs create on the dev branch.
// Runs in Node (vitest.config.ts and global-setup.ts), not in the Worker.

// test_<seconds since 1970>_<random>, and the same with _ent for the run's
// enterprise-tier database. The time in the name lets a later run spot
// databases a crashed run never dropped, and drop them.
const NAME = /^test_(\d{10})_[0-9a-f]{8}(_ent)?$/;

// The run's second database, standing in for an enterprise company's own.
export function enterpriseTestDatabaseName(name: string): string {
  return `${name}_ent`;
}

// A crashed run's database is dropped once it is this old.
const LEFTOVER_AFTER_SECONDS = 60 * 60;

export function testDatabaseName(now = Date.now()): string {
  const random = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `test_${Math.floor(now / 1000)}_${random}`;
}

// Database names can't be query parameters, so a name is only put into SQL
// after it passes this check.
export function isTestDatabaseName(name: string): boolean {
  return NAME.test(name);
}

export function isLeftoverTestDatabase(name: string, now = Date.now()): boolean {
  const match = NAME.exec(name);
  return match !== null && Number(match[1]) < now / 1000 - LEFTOVER_AFTER_SECONDS;
}

// The same connection string, pointing at another database on the same branch.
export { withDatabase } from "../scripts/env.ts";
