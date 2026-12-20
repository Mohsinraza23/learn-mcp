// The only file in the Worker that talks to Postgres. Tools never import pg:
// they get a Database (below) and ask it for a read-only transaction.
//
// This file imports nothing but pg and src/trace.ts (which imports nothing), so
// the migration runner (scripts/), which runs in Node rather than in the Worker,
// can use newClient() as well.
import { Client } from "pg";
import type { QueryResultRow } from "pg";
import { StripeError } from "./billing/stripe-error.ts";
import { type SpanLike, traced } from "./trace.ts";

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
    console.error(`Postgres connection for ${purpose} failed`, describeError(error));
  });
  return client;
}

// What to log about an error: its kind, never its contents. A Postgres error's
// message and detail can quote the values of a row ("Key (org_id,
// order_ref)=(…) already exists", "invalid input syntax for type integer:
// \"…\""), so they stay out of logs; the SQLSTATE code, the constraint and
// the table say what went wrong without saying whose data it was (19.10).
export function describeError(error: unknown): Record<string, string> {
  if (!(error instanceof Error)) return { kind: typeof error };
  // Already cleaned of keys, IDs and emails.
  if (error instanceof StripeError) return error.details;
  const e = error as Error & { code?: unknown; constraint?: unknown; table?: unknown; column?: unknown; routine?: unknown };
  const fields: Record<string, string> = { kind: e.name };
  for (const key of ["code", "constraint", "table", "column", "routine"] as const) {
    if (typeof e[key] === "string") fields[key] = e[key];
  }
  // Our own errors (time limits, a missing company) carry no row data, so
  // their message is safe and useful. Anything else from Postgres is not.
  if (error instanceof DatabaseTimeoutError || error instanceof MissingTenantError) fields.message = error.message;
  return fields;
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

// The same shape is used for writes: a write tool's queries go through it too.
export type Query = ReadQuery;

// The company a transaction acts for. The TenantContext (src/tenant.ts) that
// serveMcp() resolves from the verified token fits it, so a tool passes its
// context straight in: the company never comes from tool input. Kept as its
// own small type so this file doesn't import the tenant module.
export interface TransactionTenant {
  orgId: string;
}

export interface Database {
  // The ONLY way the tools reach Postgres. Runs `work` in its own connection,
  // inside one transaction that acts for one company:
  //   1. BEGIN (READ ONLY unless options.write is set);
  //   2. set_config('app.tenant_id', <company>, true): the company that every
  //      row-level security policy (migration 0006) compares org_id with. The
  //      `true` makes it last only until this transaction ends, so a pooled
  //      connection never carries one company's setting into the next
  //      request (book lesson 19.9). The company goes in as $1, a parameter;
  //   3. the tool's queries;
  //   4. COMMIT, or ROLLBACK if anything threw, so a write tool never leaves
  //      half its rows behind.
  // A read-only transaction also makes Postgres refuse any INSERT, UPDATE,
  // DELETE or CREATE, so a read tool can't change data even if its SQL has a
  // mistake.
  forTenant<T>(tenant: TransactionTenant, work: (query: Query) => Promise<T>, options?: { write?: boolean }): Promise<T>;
}

// Thrown before connecting when a transaction is asked for without a company.
// Row-level security would show such a transaction nothing anyway (it fails
// closed), but an empty company is always a bug, so it is refused loudly.
export class MissingTenantError extends Error {}

// The one place the company is set on a connection: by the Worker's
// forTenant() and by the owner's scripts (the seed), which run their own
// transactions. Must run inside a transaction, as the first statement.
export async function setTenant(client: { query(text: string, values?: unknown[]): Promise<unknown> }, orgId: string): Promise<void> {
  if (typeof orgId !== "string" || orgId.trim() === "") throw new MissingTenantError("No company to act for.");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

// The Database the Worker uses. It only keeps the connection string; nothing
// connects until a tool asks for a transaction. Tests may pass shorter limits.
export function neonDatabase(connectionString: string, limits: Partial<Limits> = {}): Database {
  const resolved = { ...DEFAULT_LIMITS, ...limits };
  return {
    forTenant: (tenant, work, options = {}) => {
      if (typeof tenant?.orgId !== "string" || tenant.orgId.trim() === "") {
        return Promise.reject(new MissingTenantError("No company to act for."));
      }
      // One span per transaction. Cloudflare can't see inside a Postgres
      // connection, so without it a slow query looks like a slow tool.
      return traced("db.transaction", { "db.system.name": "postgresql", "app.org_id": tenant.orgId, "app.write": options.write === true }, (span) =>
        transaction(connectionString, resolved, options.write ? "BEGIN" : "BEGIN READ ONLY", tenant.orgId, work, span),
      );
    },
  };
}

// One connection per transaction, opened and closed here. A Worker must not
// keep a connection between requests (each request may run in a different
// copy of the Worker), so there is no pool in this code. Hyperdrive is the
// pool: the connection opened here goes to Hyperdrive, which hands the work to
// one of its warm connections to Neon, so opening one per transaction is cheap.
async function transaction<T>(
  connectionString: string,
  limits: Limits,
  begin: "BEGIN READ ONLY" | "BEGIN",
  orgId: string,
  work: (query: Query) => Promise<T>,
  span: SpanLike,
): Promise<T> {
  let queries = 0;
  const client = newClient(connectionString, begin === "BEGIN" ? "a read-write transaction" : "a read-only transaction", limits);
  const run = <R extends QueryResultRow>(text: string, values?: unknown[]) =>
    withDeadline(client.query<R>(text, values), limits.queryTimeoutMs, "A Postgres query");
  try {
    // Its own span: a sleeping Neon compute shows here, not in the queries.
    await traced("db.connect", {}, () => withDeadline(client.connect(), limits.connectTimeoutMs, "Connecting to Postgres"));
    await run(begin);
    await setTenant({ query: run }, orgId);
    const query: ReadQuery = async <R extends QueryResultRow>(text: string, values?: unknown[]) => {
      queries += 1;
      return (await run<R>(text, values)).rows;
    };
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
    // How many the tool ran: a number that grows with the data is a loop to fix.
    span.setAttributes({ "app.queries": queries });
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
  const closed = client.end().catch((error: unknown) => console.error("Closing a Postgres connection failed", describeError(error)));
  await withDeadline(closed, ms, "Closing a Postgres connection").catch(() => {
    console.warn(`A Postgres connection did not close within ${ms} ms; continuing without waiting for it.`);
  });
}
