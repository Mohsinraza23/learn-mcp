import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DatabaseTimeoutError, MissingTenantError, neonDatabase, newClient, setTenant } from "../src/db";

// These run real SQL on this run's own Neon database (see global-setup.ts),
// through the same pg driver, the same TCP sockets and the same role
// (stockroom_app, through HYPERDRIVE) the deployed Worker uses.
const database = neonDatabase(env.HYPERDRIVE.connectionString);
const TENANT = { orgId: "db-test-company" };
const read = <R extends Record<string, unknown>>(sql: string, values?: unknown[]) =>
  database.forTenant(TENANT, (query) => query<R>(sql, values));

describe("the Neon connection", () => {
  it("reaches this run's own test database, never a deployed environment's branch", async () => {
    expect(await read("SELECT current_database() AS name")).toEqual([{ name: env.TEST_DATABASE_NAME }]);
  });

  it("sends values separately from the SQL text", async () => {
    // If the value were pasted into the SQL, the quote would break it.
    const tricky = "O'Brien'); DROP TABLE x; --";
    expect(await read("SELECT $1::text AS echoed", [tricky])).toEqual([{ echoed: tricky }]);
  });

  it("refuses any write inside a read-only transaction", async () => {
    const attempt = read("INSERT INTO audit_log (org_id, actor, action, outcome, request_id) VALUES ('db-test-company', 'x', 'x', 'ok', 'x')");
    // 25006 is Postgres's "read_only_sql_transaction" error.
    await expect(attempt).rejects.toMatchObject({ code: "25006" });
  });

  it("passes a failed query's error on, and the next transaction still works", async () => {
    await expect(read("SELECT * FROM no_such_table")).rejects.toMatchObject({
      code: "42P01", // undefined_table
    });
    expect(await read("SELECT 1 AS one")).toEqual([{ one: 1 }]);
  });

  it("fails a connection that never answers within its limit, instead of waiting forever", async () => {
    // 192.0.2.1 is reserved for documentation: nothing there ever answers.
    // pg's own connect timeout doesn't work in the Workers runtime (this took
    // 21 seconds with it alone), so db.ts enforces the limit itself.
    const unreachable = neonDatabase("postgresql://nobody:nothing@192.0.2.1:5432/none", { connectTimeoutMs: 1_000 });
    const started = Date.now();
    await expect(unreachable.forTenant(TENANT, (query) => query("SELECT 1"))).rejects.toThrow(DatabaseTimeoutError);
    // 1 s to connect, plus at most 2 s each for the rollback and close attempts.
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  it("gives every Client an error listener", () => {
    const client = newClient(env.TEST_OWNER_DATABASE_URL, "a test");
    expect(client.listenerCount("error")).toBe(1);
  });
});

describe("forTenant: one company per transaction", () => {
  it("sets the company inside the transaction, as a parameter", async () => {
    const tricky = "org'; SELECT 1; --";
    const rows = await database.forTenant({ orgId: tricky }, (query) => query("SELECT current_setting('app.tenant_id', true) AS tenant"));
    expect(rows).toEqual([{ tenant: tricky }]);
  });

  it("leaves nothing set on the connection once the transaction ends (set_config(..., true))", async () => {
    // One connection, two transactions: what Hyperdrive's pool does when it
    // hands the same Neon connection to the next request.
    const client = newClient(env.HYPERDRIVE.connectionString, "the per-transaction setting test");
    await client.connect();
    try {
      await client.query("BEGIN");
      await setTenant(client, "company-a");
      expect((await client.query("SELECT current_setting('app.tenant_id', true) AS t")).rows).toEqual([{ t: "company-a" }]);
      await client.query("COMMIT");

      const after = await client.query("SELECT current_setting('app.tenant_id', true) AS t");
      // Postgres keeps a once-used setting as an empty string, never the old company.
      expect(["", null]).toContain(after.rows[0]?.t);
    } finally {
      await client.end();
    }
  });

  it("refuses to run without a company", async () => {
    for (const orgId of ["", "   ", undefined as unknown as string]) {
      await expect(database.forTenant({ orgId }, (query) => query("SELECT 1"))).rejects.toThrow(MissingTenantError);
    }
  });

  it("opens a read-write transaction only when asked to", async () => {
    const mode = (write: boolean) =>
      database.forTenant(TENANT, (query) => query<{ ro: string }>("SELECT current_setting('transaction_read_only') AS ro"), { write });
    expect(await mode(false)).toEqual([{ ro: "on" }]);
    expect(await mode(true)).toEqual([{ ro: "off" }]);
  });
});
