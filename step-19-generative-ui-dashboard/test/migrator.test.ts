import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { newClient } from "../src/db";
import { checksum, migrate, MigrationError, orderMigrations, type MigrationFile } from "../scripts/migrator";

// The runner, on this run's own Neon database. Each test gets its own record
// table and its own table names, so the tests never touch the real
// schema_migrations table or each other.

describe("migration file names", () => {
  const file = (fileName: string): MigrationFile => ({ fileName, sql: "SELECT 1;" });

  it("orders files by their number", () => {
    const ordered = orderMigrations([file("0002_second.sql"), file("0001_first.sql")]);
    expect(ordered.map((m) => [m.version, m.name])).toEqual([
      [1, "first"],
      [2, "second"],
    ]);
  });

  it("refuses a name that isn't four digits, an underscore and snake_case", () => {
    for (const name of ["1_first.sql", "0001-first.sql", "0001_First.sql", "0001_first.txt"]) {
      expect(() => orderMigrations([file(name)]), name).toThrow(MigrationError);
    }
  });

  it("refuses a gap, a repeated number, or a first file that isn't 0001", () => {
    expect(() => orderMigrations([file("0001_a.sql"), file("0003_c.sql")])).toThrow("Expected migration 0002 next");
    expect(() => orderMigrations([file("0001_a.sql"), file("0001_b.sql")])).toThrow("Expected migration 0002 next");
    expect(() => orderMigrations([file("0002_b.sql")])).toThrow("Expected migration 0001 next");
  });

  it("gives a file the same checksum with Windows or Unix line endings", async () => {
    expect(await checksum("SELECT 1;\r\nSELECT 2;\r\n")).toBe(await checksum("SELECT 1;\nSELECT 2;\n"));
  });
});

describe("running migrations", () => {
  let client: Client;
  let id: string;
  let table: string;

  beforeEach(async () => {
    id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    table = `migrations_test_${id}`;
    client = newClient(env.TEST_OWNER_DATABASE_URL, "a migration test");
    await client.connect();
  });

  afterEach(async () => {
    await client.query(`DROP TABLE IF EXISTS ${table}, a_${id}, b_${id}`);
    await client.end();
  });

  const files = (): MigrationFile[] => [
    { fileName: "0001_create_a.sql", sql: `CREATE TABLE a_${id} (id integer PRIMARY KEY);` },
    { fileName: "0002_create_b.sql", sql: `CREATE TABLE b_${id} (id integer PRIMARY KEY); INSERT INTO a_${id} VALUES (1);` },
  ];
  const tableExists = async (name: string) =>
    (await client.query<{ found: string | null }>("SELECT to_regclass($1)::text AS found", [name])).rows[0]?.found !== null;

  it("applies pending files in order, records them, and does nothing the second time", async () => {
    const first = await migrate(client, files(), { table });
    expect(first.applied).toEqual(["0001_create_a.sql", "0002_create_b.sql"]);
    expect(await tableExists(`b_${id}`)).toBe(true);

    const recorded = await client.query(`SELECT version, name FROM ${table} ORDER BY version`);
    expect(recorded.rows).toEqual([
      { version: 1, name: "create_a" },
      { version: 2, name: "create_b" },
    ]);

    const second = await migrate(client, files(), { table });
    expect(second).toEqual({ applied: [], alreadyApplied: ["0001_create_a.sql", "0002_create_b.sql"], pending: [] });
  });

  it("only reports with statusOnly, and creates nothing", async () => {
    const status = await migrate(client, files(), { table, statusOnly: true });
    expect(status.pending).toEqual(["0001_create_a.sql", "0002_create_b.sql"]);
    expect(await tableExists(table)).toBe(false);
    expect(await tableExists(`a_${id}`)).toBe(false);
  });

  it("refuses to go on when a file that already ran has been edited", async () => {
    await migrate(client, files().slice(0, 1), { table });
    const edited = files();
    edited[0] = { fileName: "0001_create_a.sql", sql: `CREATE TABLE a_${id} (id bigint PRIMARY KEY);` };
    await expect(migrate(client, edited, { table })).rejects.toThrow("0001_create_a.sql has changed since it ran");
    expect(await tableExists(`b_${id}`)).toBe(false);
  });

  it("refuses to go on when a file that already ran is missing", async () => {
    await migrate(client, files(), { table });
    await expect(migrate(client, files().slice(0, 1), { table })).rejects.toThrow("its file is missing");
  });

  it("rolls back a failing file completely and keeps the files before it", async () => {
    const broken = files();
    // The first statement works and the second fails, so this also shows the
    // first one is undone with it.
    broken[1] = { fileName: "0002_create_b.sql", sql: `CREATE TABLE b_${id} (id integer); SELECT * FROM no_such_table;` };

    await expect(migrate(client, broken, { table })).rejects.toThrow("0002_create_b.sql failed and was rolled back");
    expect(await tableExists(`a_${id}`)).toBe(true);
    expect(await tableExists(`b_${id}`)).toBe(false);
    expect((await client.query(`SELECT version FROM ${table}`)).rows).toEqual([{ version: 1 }]);

    // Once the file is fixed, the next run picks up from it.
    expect((await migrate(client, files(), { table })).applied).toEqual(["0002_create_b.sql"]);
  });
});
