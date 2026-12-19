import { env } from "cloudflare:workers";
import type { QueryResultRow } from "pg";
import { newClient } from "../src/db";

// Reads as the OWNER role on this run's database, for test checks only: the
// catalog, and rows across both demo companies. On Neon the owner role has
// BYPASSRLS, so these reads see every company. The Worker never gets this
// connection (it uses HYPERDRIVE, as stockroom_app), and test/roles.test.ts
// proves the connector can't do the same.
// ownerUrl: the shared test database by default, or
// env.TEST_ENTERPRISE_OWNER_DATABASE_URL for the enterprise one.
export async function ownerRows<R extends QueryResultRow = QueryResultRow>(
  sql: string,
  values: unknown[] = [],
  ownerUrl: string = env.TEST_OWNER_DATABASE_URL,
): Promise<R[]> {
  const client = newClient(ownerUrl, "a test check as the owner");
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const { rows } = await client.query<R>(sql, values);
    await client.query("COMMIT");
    return rows;
  } finally {
    await client.end();
  }
}

// One change as the owner, on this run's throwaway test database only: for a
// test that needs a row to change behind the server's back.
export async function ownerWrite(sql: string, values: unknown[] = [], ownerUrl: string = env.TEST_OWNER_DATABASE_URL): Promise<void> {
  const client = newClient(ownerUrl, "a test change as the owner");
  await client.connect();
  try {
    await client.query(sql, values);
  } finally {
    await client.end();
  }
}
