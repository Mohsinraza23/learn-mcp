// The only file in the Worker that talks to Postgres. Tools never import pg:
// they get a Database (below) and ask it for a read-only transaction.
//
// This file imports nothing but pg, so the migration runner (scripts/), which
// runs in Node rather than in the Worker, can use newClient() as well.
import { Client } from "pg";
import type { QueryResultRow } from "pg";

// How long each part of a transaction may take before we give up on it.
export interface Limits {
  // Opening the connection (network, TLS, sign-in).
  connectTimeoutMs: number;
  // One query. 0 means no limit, which the migration runner uses because a
  // migration on real data may be slow.
  queryTimeoutMs: number;
}

const DEFAULT_LIMITS: Limits = { connectTimeoutMs: 10_000, queryTimeoutMs: 15_000 };

// Every pg Client is made here, so every one gets an error listener. A Client
// is an event emitter: if its connection drops while it is idle (Neon closes
// idle connections, a network blip), it emits "error". With no listener, that
// event is thrown as an unhandled error and takes the whole request (or the
// migration script) down with it. With one, we log it.
//
// pg's own time limits are set too. They work in Node (the migration runner
// and test setup), but NOT reliably in the Workers runtime: there, pg's
// timeout asks the socket to close, and the socket first waits for a write
// that can never finish on a connection that never opened. So the Worker's
// transactions below also enforce the limits themselves, with withDeadline().
export function newClient(connectionString: string, purpose: string, limits: Partial<Limits> = {}): Client {
  const { connectTimeoutMs, queryTimeoutMs } = { ...DEFAULT_LIMITS, ...limits };
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: connectTimeoutMs,
    query_timeout: queryTimeoutMs,
  });
  client.on("error", (error) => {
    console.error(`Postgres connection for ${purpose} failed`, error);
  });
  return client;
}

// The error a transaction fails with when Postgres doesn't answer in time.
export class DatabaseTimeoutError extends Error {}

// Settles with `work`, or rejects with a DatabaseTimeoutError after `ms`,
// whichever comes first. If `work` settles later, its result is dropped (and
// its error, if any, is already handled by the race), so nothing leaks out.
export async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  if (ms <= 0) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DatabaseTimeoutError(`${what} took longer than ${ms} ms.`)), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// Runs one parameterized query and returns its rows. Values go in $1, $2, …
// and are sent separately from the SQL text, so they are never pasted into it.
export type ReadQuery = <R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => Promise<R[]>;

export interface Database {
  // Runs `work` in its own connection, inside one READ ONLY transaction.
  // Postgres itself then refuses any INSERT, UPDATE, DELETE or CREATE, so a
  // read tool can't change data even if its SQL has a mistake.
  readOnly<T>(work: (query: ReadQuery) => Promise<T>): Promise<T>;
}

// The Database the Worker uses. It only keeps the connection string; nothing
// connects until a tool asks for a transaction. Tests may pass shorter limits.
export function neonDatabase(connectionString: string, limits: Partial<Limits> = {}): Database {
  const resolved = { ...DEFAULT_LIMITS, ...limits };
  return {
    readOnly: (work) => readOnlyTransaction(connectionString, resolved, work),
  };
}

// One connection per transaction, opened and closed here. A Worker must not
// keep a connection between requests (each request may run in a different
// copy of the Worker), so there is no pool. Step 6 puts Hyperdrive in front of
// Neon, which keeps warm connections for us.
async function readOnlyTransaction<T>(
  connectionString: string,
  limits: Limits,
  work: (query: ReadQuery) => Promise<T>,
): Promise<T> {
  const client = newClient(connectionString, "a read-only transaction", limits);
  const run = <R extends QueryResultRow>(text: string, values?: unknown[]) =>
    withDeadline(client.query<R>(text, values), limits.queryTimeoutMs, "A Postgres query");
  try {
    await withDeadline(client.connect(), limits.connectTimeoutMs, "Connecting to Postgres");
    await run("BEGIN READ ONLY");
    const query: ReadQuery = async <R extends QueryResultRow>(text: string, values?: unknown[]) => (await run<R>(text, values)).rows;
    const result = await work(query);
    await run("COMMIT");
    return result;
  } catch (error) {
    // Undo the transaction if it started. If the connection itself is broken,
    // the rollback fails or times out too; the original error is the one worth
    // reporting.
    await withDeadline(client.query("ROLLBACK"), CLOSE_TIMEOUT_MS, "Rolling back").catch(() => {});
    throw error;
  } finally {
    await closeWithin(client, CLOSE_TIMEOUT_MS);
  }
}

// How long to wait for a connection to roll back or close before giving up on it.
const CLOSE_TIMEOUT_MS = 2_000;

// Closes a connection, but never waits longer than `ms`. client.end() only
// finishes when the socket reports "close". On the Workers runtime the socket
// sometimes reports an error instead (the error listener logs "This socket
// has been closed"), and then end() would wait forever, holding up a request
// whose answer is already known. The work is done by then, so we stop waiting.
async function closeWithin(client: Client, ms: number): Promise<void> {
  const closed = client.end().catch((error: unknown) => console.error("Closing a Postgres connection failed", error));
  await withDeadline(closed, ms, "Closing a Postgres connection").catch(() => {
    console.warn(`A Postgres connection did not close within ${ms} ms; continuing without waiting for it.`);
  });
}
