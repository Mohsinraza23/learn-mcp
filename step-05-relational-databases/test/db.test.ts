import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DatabaseTimeoutError, neonDatabase, newClient } from "../src/db";

// These run real SQL on this run's own Neon database (see global-setup.ts),
// through the same pg driver and the same TCP sockets the deployed Worker uses.
const database = neonDatabase(env.DATABASE_URL);

describe("the Neon connection", () => {
  it("reaches this run's own test database, never the step-05 branch's", async () => {
    const rows = await database.readOnly((query) => query<{ name: string }>("SELECT current_database() AS name"));
    expect(rows).toEqual([{ name: env.TEST_DATABASE_NAME }]);
  });

  it("sends values separately from the SQL text", async () => {
    // If the value were pasted into the SQL, the quote would break it.
    const tricky = "O'Brien'); DROP TABLE x; --";
    const rows = await database.readOnly((query) => query<{ echoed: string }>("SELECT $1::text AS echoed", [tricky]));
    expect(rows).toEqual([{ echoed: tricky }]);
  });

  it("refuses any write inside a read-only transaction", async () => {
    const attempt = database.readOnly((query) => query("CREATE TABLE should_not_exist (id integer)"));
    // 25006 is Postgres's "read_only_sql_transaction" error.
    await expect(attempt).rejects.toMatchObject({ code: "25006" });

    const rows = await database.readOnly((query) =>
      query<{ found: string | null }>("SELECT to_regclass('should_not_exist')::text AS found"),
    );
    expect(rows).toEqual([{ found: null }]);
  });

  it("passes a failed query's error on, and the next transaction still works", async () => {
    await expect(database.readOnly((query) => query("SELECT * FROM no_such_table"))).rejects.toMatchObject({
      code: "42P01", // undefined_table
    });
    expect(await database.readOnly((query) => query("SELECT 1 AS one"))).toEqual([{ one: 1 }]);
  });

  it("fails a connection that never answers within its limit, instead of waiting forever", async () => {
    // 192.0.2.1 is reserved for documentation: nothing there ever answers.
    // pg's own connect timeout doesn't work in the Workers runtime (this took
    // 21 seconds with it alone), so db.ts enforces the limit itself.
    const unreachable = neonDatabase("postgresql://nobody:nothing@192.0.2.1:5432/none", { connectTimeoutMs: 1_000 });
    const started = Date.now();
    await expect(unreachable.readOnly((query) => query("SELECT 1"))).rejects.toThrow(DatabaseTimeoutError);
    // 1 s to connect, plus at most 2 s each for the rollback and close attempts.
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  it("gives every Client an error listener", () => {
    const client = newClient(env.DATABASE_URL, "a test");
    expect(client.listenerCount("error")).toBe(1);
  });
});
