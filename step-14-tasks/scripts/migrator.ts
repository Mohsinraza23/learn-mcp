// The migration runner's logic: which numbered SQL files have run on a
// database, which haven't, and running the rest in order.
//
// It is plain TypeScript with no file or Node imports, so two places can use
// it: the `npm run db:migrate:*` scripts (scripts/migrate.ts, in Node) and the
// tests (in the Workers runtime), which give it files from memory.
import type { Client } from "pg";

// One file from db/migrations: its name and its SQL text.
export interface MigrationFile {
  fileName: string;
  sql: string;
}

// A file whose name has been checked: 0001_flat_sales.sql is version 1, "flat_sales".
export interface Migration extends MigrationFile {
  version: number;
  name: string;
}

export interface MigrateResult {
  // Ran during this call, in order.
  applied: string[];
  // Had already run before this call.
  alreadyApplied: string[];
  // Not run yet. Only filled in when statusOnly is set; otherwise empty, because
  // everything pending was applied.
  pending: string[];
}

export interface MigrateOptions {
  // The table that records which migrations ran. Tests pass their own name so
  // they never touch the real record.
  table?: string;
  // Report what would run, and change nothing.
  statusOnly?: boolean;
}

// An error with a message written for the person running the migration.
export class MigrationError extends Error {}

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const TABLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

// Any fixed number works: every run of this runner asks Postgres for the same
// lock, so two runs on one database (two terminals, a test run and a deploy)
// wait for each other instead of applying the same file twice.
const LOCK_KEY = 2026_0505;

// Checks the file names and puts them in order. Versions must run 1, 2, 3, …
// with no gap and no repeat, so every database applies the same files in the
// same order.
export function orderMigrations(files: MigrationFile[]): Migration[] {
  const migrations = files
    .map((file): Migration => {
      const match = FILE_NAME.exec(file.fileName);
      if (!match) {
        throw new MigrationError(
          `${file.fileName} is not a migration file name. Use four digits, an underscore and a short snake_case name ending in .sql, such as 0001_flat_sales.sql.`,
        );
      }
      return { ...file, version: Number(match[1]), name: match[2] ?? "" };
    })
    .sort((a, b) => a.version - b.version);

  migrations.forEach((migration, index) => {
    const expected = index + 1;
    if (migration.version !== expected) {
      throw new MigrationError(
        `Expected migration ${String(expected).padStart(4, "0")} next, but found ${migration.fileName}. Migrations are numbered from 0001, with no gaps and no two files sharing a number.`,
      );
    }
  });
  return migrations;
}

// A fingerprint of a file's SQL. If a file that already ran is edited later,
// its fingerprint no longer matches the recorded one and the runner stops.
// Windows line endings are turned into Unix ones first, so the same file
// checked out on Windows and on Linux gets the same fingerprint.
export async function checksum(sql: string): Promise<string> {
  const bytes = new TextEncoder().encode(sql.replace(/\r\n/g, "\n"));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Applies every migration that hasn't run on this database yet, in order,
// each in its own transaction, and records each one in the same transaction.
// So a file either runs completely and is recorded, or fails and leaves no
// trace, and the next run starts again from that file.
export async function migrate(client: Client, files: MigrationFile[], options: MigrateOptions = {}): Promise<MigrateResult> {
  const table = options.table ?? "schema_migrations";
  if (!TABLE_NAME.test(table)) throw new MigrationError(`${table} is not a valid table name for the migration record.`);
  const migrations = orderMigrations(files);

  await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    const exists = await client.query<{ found: string | null }>("SELECT to_regclass($1)::text AS found", [table]);
    if (exists.rows[0]?.found == null) {
      if (options.statusOnly) {
        return { applied: [], alreadyApplied: [], pending: migrations.map((m) => m.fileName) };
      }
      // The record of what ran. One row per migration; the file name's number
      // is the primary key, so no migration can be recorded twice.
      await client.query(`
        CREATE TABLE ${table} (
          version    integer     PRIMARY KEY,
          name       text        NOT NULL,
          checksum   text        NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`);
    }

    const recorded = await client.query<{ version: number; name: string; checksum: string }>(
      `SELECT version, name, checksum FROM ${table} ORDER BY version`,
    );
    const alreadyApplied: string[] = [];
    for (const [index, row] of recorded.rows.entries()) {
      const migration = migrations[index];
      const label = `Migration ${String(row.version).padStart(4, "0")} (${row.name})`;
      if (row.version !== index + 1) {
        throw new MigrationError(`${label} is recorded out of order in ${table}. The record has been changed by hand; fix it before migrating.`);
      }
      if (!migration) {
        throw new MigrationError(
          `${label} has run on this database, but its file is missing from db/migrations. Restore the file: never delete a migration that has run.`,
        );
      }
      if ((await checksum(migration.sql)) !== row.checksum) {
        throw new MigrationError(
          `${migration.fileName} has changed since it ran on this database. Never edit a migration that has run: undo your edit and put the change in a new migration.`,
        );
      }
      alreadyApplied.push(migration.fileName);
    }

    const pending = migrations.slice(recorded.rows.length);
    if (options.statusOnly) return { applied: [], alreadyApplied, pending: pending.map((m) => m.fileName) };

    const applied: string[] = [];
    for (const migration of pending) {
      try {
        await client.query("BEGIN");
        // No values, so pg sends the whole file as one simple query, and a
        // file may hold several statements.
        await client.query(migration.sql);
        await client.query(`INSERT INTO ${table} (version, name, checksum) VALUES ($1, $2, $3)`, [
          migration.version,
          migration.name,
          await checksum(migration.sql),
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        const reason = error instanceof Error ? error.message : String(error);
        throw new MigrationError(
          `${migration.fileName} failed and was rolled back, so the database is as it was before that file. ${applied.length} file(s) before it did run. Fix the file and run again. Postgres said: ${reason}`,
          { cause: error },
        );
      }
      applied.push(migration.fileName);
    }
    return { applied, alreadyApplied, pending: [] };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
  }
}
