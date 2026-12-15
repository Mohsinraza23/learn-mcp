// Reads the numbered SQL files from db/migrations, in Node. Used by the
// migrate script and by the test setup.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MigrationFile } from "./migrator.ts";

// Plain path strings rather than URLs: this project's types describe the
// Worker's URL, which Node's file functions don't accept.
const HERE = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = join(HERE, "..", "db", "migrations");

export async function readMigrationFiles(dir: string = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    // No folder yet means no migrations yet.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // Only .sql files are migrations; anything else in the folder is ignored.
  const sqlNames = names.filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(sqlNames.map(async (fileName) => ({ fileName, sql: await readFile(join(dir, fileName), "utf8") })));
}
