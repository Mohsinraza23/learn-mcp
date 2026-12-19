import { DurableObject } from "cloudflare:workers";
import {
  SubscriptionStore,
  type ClaimResult,
  type DeliveryOutcome,
  type NewSubscription,
  type PendingDelivery,
  type QueuedEvent,
  type SubscribeResult,
  type SubscriptionsOf,
} from "./events/subscriptions";
import { tenantObjectName, type TenantContext } from "./tenant";

// UserState: one Durable Object per signed-in user in one company (step 11).
//
// What it holds: state that must be exact across tool calls but doesn't
// belong in the business database: the user's draft order, built over several
// messages, and the timestamps of their recent write-tool calls, for the rate
// limit. Orders themselves stay in Neon; this object never holds one after it
// is submitted. Since step 15 it also holds the user's webhook subscriptions
// and what was delivered to each (src/events/subscriptions.ts).
//
// Why a Durable Object: Cloudflare runs at most one copy of an object for each
// name, anywhere in the world, and every request for that name reaches it.
// Its methods below make no `await` between reading and writing their own
// storage, so two calls can never interleave inside one of them: a draft
// change or a rate-limit check is all or nothing, and two calls at the same
// moment are simply handled one after the other. KV can be a minute out of
// date, and an in-memory variable in the Worker would differ per copy.
//
// The name: org:<orgId>:user:<userId>, built by tenantObjectName() from the
// verified tenant context only (userStateFor below). Never from tool input:
// a name from input could reach another user's or company's object.
//
// The /mcp handler stays stateless (createMcpHandler): this object holds
// application state for a person, not an MCP session.

// At most this many write-tool calls per user per minute (sliding window).
export const RATE_LIMIT = { calls: 20, windowMs: 60_000 } as const;
// A draft no one has changed for this long is cleared by the alarm.
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
// The same limit as create_order.
export const MAX_DRAFT_LINES = 50;
// If the alarm itself fails, it tries again after this long.
const ALARM_RETRY_MS = 5 * 60 * 1000;

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface Draft {
  // The order number the user chose, or null: submit_draft then makes one.
  orderRef: string | null;
  customerEmail: string | null;
  // YYYY-MM-DD, or null for "the day it is submitted".
  saleDate: string | null;
  lines: DraftLine[];
  // Last change, in milliseconds since 1970 (UTC).
  updatedAt: number;
  // Set while a submit is under way or failed part-way: the order number that
  // submit uses, kept so every retry uses the same one. The draft can't be
  // changed while it is set.
  submitRef: string | null;
}

// A change to the draft. Each line sets that product's quantity; 0 removes it.
export interface DraftChange {
  orderRef?: string;
  customerEmail?: string;
  saleDate?: string;
  lines?: DraftLine[];
}

export type DraftUpdate = { ok: true; draft: Draft } | { ok: false; reason: "submitting" | "too_many_lines" };

export type RateDecision =
  | { ok: true; remaining: number }
  | { ok: false; retryAfterMs: number; limit: number; windowMs: number };

export type BeginSubmit = { ok: true; draft: Draft; submitRef: string } | { ok: false; reason: "empty" | "no_customer" };

type DraftRow = {
  order_ref: string | null;
  customer_email: string | null;
  sale_date: string | null;
  updated_at: number;
  submit_ref: string | null;
};

// Thrown inside a storage transaction to roll it back.
class TooManyLines extends Error {}

export class UserState extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly events: SubscriptionStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // The object's own SQLite database. sql.exec is synchronous, so the tables
    // exist before any method below can run.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        order_ref TEXT,
        customer_email TEXT,
        sale_date TEXT,
        updated_at INTEGER NOT NULL,
        submit_ref TEXT
      );
      CREATE TABLE IF NOT EXISTS draft_lines (
        product TEXT PRIMARY KEY,
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        position INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rate_hits (at_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS used_confirmations (nonce TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
    `);
    // Adds its own tables the same way. A new table needs no change to the
    // class's export in cloudflare.config.ts: that is only for new or renamed classes.
    this.events = new SubscriptionStore(ctx.storage);
  }

  // ---- Rate limit -------------------------------------------------------------

  // One write-tool call. Allowed if fewer than RATE_LIMIT.calls were allowed in
  // the last RATE_LIMIT.windowMs; otherwise says how long until one more is.
  // Refused calls aren't counted, so the user is back in as soon as the
  // oldest allowed call leaves the window. One synchronous transaction, so
  // simultaneous calls can't both take the last place.
  takeToken(): RateDecision {
    const now = Date.now();
    const { calls, windowMs } = RATE_LIMIT;
    return this.ctx.storage.transactionSync((): RateDecision => {
      this.sql.exec("DELETE FROM rate_hits WHERE at_ms <= ?", now - windowMs);
      const row = this.sql.exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at_ms) AS oldest FROM rate_hits").one();
      if (row.n >= calls) {
        return { ok: false, retryAfterMs: Math.max(1, (row.oldest ?? now) + windowMs - now), limit: calls, windowMs };
      }
      this.sql.exec("INSERT INTO rate_hits (at_ms) VALUES (?)", now);
      return { ok: true, remaining: calls - row.n - 1 };
    });
  }

  // ---- Confirmations (step 16) --------------------------------------------------

  // Uses up one confirmation (src/confirm.ts). False if it was used before, so
  // an approval can't be replayed, even by two calls at the same moment: the
  // seal proves who and what, and only this object can know "already". A row
  // is kept for as long as the seal could still be valid.
  useConfirmation(nonce: string, ttlMs: number): boolean {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM used_confirmations WHERE until_ms <= ?", now);
      const { n } = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM used_confirmations WHERE nonce = ?", nonce).one();
      if (n > 0) return false;
      this.sql.exec("INSERT INTO used_confirmations (nonce, until_ms) VALUES (?, ?)", nonce, now + ttlMs);
      return true;
    });
  }

  // ---- Draft order ------------------------------------------------------------

  viewDraft(): Draft | null {
    return this.readDraft();
  }

  async updateDraft(change: DraftChange): Promise<DraftUpdate> {
    const now = Date.now();
    let result: DraftUpdate;
    try {
      result = this.ctx.storage.transactionSync((): DraftUpdate => {
        const current = this.readDraft();
        if (current?.submitRef) return { ok: false, reason: "submitting" };
        if (!current) this.sql.exec("INSERT INTO draft (id, updated_at) VALUES (1, ?)", now);
        if (change.orderRef !== undefined) this.sql.exec("UPDATE draft SET order_ref = ? WHERE id = 1", change.orderRef);
        if (change.customerEmail !== undefined) this.sql.exec("UPDATE draft SET customer_email = ? WHERE id = 1", change.customerEmail);
        if (change.saleDate !== undefined) this.sql.exec("UPDATE draft SET sale_date = ? WHERE id = 1", change.saleDate);
        for (const line of change.lines ?? []) {
          if (line.quantity === 0) {
            this.sql.exec("DELETE FROM draft_lines WHERE product = ?", line.product);
          } else {
            // A new product goes to the end; an existing one keeps its place.
            this.sql.exec(
              `INSERT INTO draft_lines (product, quantity, position)
               VALUES (?, ?, (SELECT coalesce(max(position), 0) + 1 FROM draft_lines))
               ON CONFLICT (product) DO UPDATE SET quantity = excluded.quantity`,
              line.product,
              line.quantity,
            );
          }
        }
        const { n } = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM draft_lines").one();
        if (n > MAX_DRAFT_LINES) throw new TooManyLines();
        this.sql.exec("UPDATE draft SET updated_at = ? WHERE id = 1", now);
        return { ok: true, draft: this.readDraft() as Draft };
      });
    } catch (error) {
      // The transaction was rolled back: the draft is as it was.
      if (error instanceof TooManyLines) return { ok: false, reason: "too_many_lines" };
      throw error;
    }
    // Every change moves the clean-up 24 hours further away. One alarm per
    // object: setting it replaces the old one.
    if (result.ok) await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return result;
  }

  // Throws the draft away. True if there was one.
  async clearDraft(): Promise<boolean> {
    const had = this.deleteDraft();
    await this.ctx.storage.deleteAlarm();
    return had;
  }

  // ---- Submitting -------------------------------------------------------------

  // Locks the draft for submitting and returns it with the order number to
  // use. The first call picks the number (the user's order_ref, or a new
  // D-... one); every later call, until finishSubmit or abortSubmit, returns
  // the same one. That is what stops a retry from creating a second order:
  // Neon refuses a second order with the same number in a company.
  beginSubmit(): BeginSubmit {
    return this.ctx.storage.transactionSync((): BeginSubmit => {
      const draft = this.readDraft();
      if (!draft || draft.lines.length === 0) return { ok: false, reason: "empty" };
      if (!draft.customerEmail) return { ok: false, reason: "no_customer" };
      const submitRef = draft.submitRef ?? draft.orderRef ?? `D-${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
      if (!draft.submitRef) this.sql.exec("UPDATE draft SET submit_ref = ? WHERE id = 1", submitRef);
      return { ok: true, draft: { ...draft, submitRef }, submitRef };
    });
  }

  // The order is saved in Neon: clear the draft. Only if it is still the one
  // that was submitted with this number (another call may have finished it).
  async finishSubmit(submitRef: string): Promise<boolean> {
    const draft = this.readDraft();
    if (draft?.submitRef !== submitRef) return false;
    this.deleteDraft();
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  // Nothing was saved and retrying as-is won't help (an unknown product, a
  // number already used by a different order): unlock the draft so the user
  // can fix it. A user-chosen number is kept; a generated one is made again.
  abortSubmit(submitRef: string): void {
    this.sql.exec("UPDATE draft SET submit_ref = NULL WHERE id = 1 AND submit_ref = ?", submitRef);
  }

  // ---- Event subscriptions (step 15) --------------------------------------------
  //
  // Thin doors to src/events/subscriptions.ts. Like the methods above, none of
  // them awaits anything, so two calls can't interleave.

  isEndpointVerified(url: string): boolean {
    return this.events.isVerified(url);
  }
  setEndpointVerified(url: string): void {
    this.events.setVerified(url);
  }
  subscribeToEvents(wanted: NewSubscription): SubscribeResult {
    return this.events.subscribe(wanted);
  }
  unsubscribeFromEvents(id: string): boolean {
    return this.events.unsubscribe(id);
  }
  clearSubscriptions(): void {
    this.events.clear();
  }
  enqueueEvents(events: QueuedEvent[]): PendingDelivery[] {
    return this.events.enqueue(events);
  }
  claimDelivery(subscriptionId: string, eventId: string): ClaimResult {
    return this.events.claim(subscriptionId, eventId);
  }
  reportDelivery(subscriptionId: string, eventId: string, outcome: DeliveryOutcome): void {
    this.events.report(subscriptionId, eventId, outcome);
  }

  // ---- Alarm ------------------------------------------------------------------

  // Runs when the alarm set by updateDraft goes off: clears a draft no one has
  // touched for DRAFT_TTL_MS. If the draft changed since (a later alarm time),
  // it sets the alarm again for then. An alarm runs at least once and is
  // retried if it throws, so it catches its own errors and sets a new one
  // instead of using up Cloudflare's retries.
  async alarm(): Promise<void> {
    try {
      const draft = this.readDraft();
      if (!draft) return;
      const due = draft.updatedAt + DRAFT_TTL_MS;
      if (Date.now() >= due) this.deleteDraft();
      else await this.ctx.storage.setAlarm(due);
    } catch (error) {
      // The kind of error only. The object's name holds the company and user
      // IDs, which our log lines carry anyway; the draft's contents never.
      console.error({ event: "user_state_alarm_failed", error: error instanceof Error ? error.name : "unknown" });
      await this.ctx.storage.setAlarm(Date.now() + ALARM_RETRY_MS);
    }
  }

  // ---- Helpers ----------------------------------------------------------------

  private readDraft(): Draft | null {
    const [meta] = this.sql
      .exec<DraftRow>("SELECT order_ref, customer_email, sale_date, updated_at, submit_ref FROM draft WHERE id = 1")
      .toArray();
    if (!meta) return null;
    const lines = this.sql.exec<{ product: string; quantity: number }>("SELECT product, quantity FROM draft_lines ORDER BY position").toArray();
    return {
      orderRef: meta.order_ref,
      customerEmail: meta.customer_email,
      saleDate: meta.sale_date,
      lines: lines.map(({ product, quantity }) => ({ product, quantity })),
      updatedAt: meta.updated_at,
      submitRef: meta.submit_ref,
    };
  }

  private deleteDraft(): boolean {
    return this.ctx.storage.transactionSync(() => {
      const had = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM draft").one().n > 0;
      this.sql.exec("DELETE FROM draft_lines");
      this.sql.exec("DELETE FROM draft");
      return had;
    });
  }
}

// What the tools may ask of the user's object. An interface, so tests that
// build the server directly can pass a stand-in.
export interface UserStateApi {
  takeToken(): Promise<RateDecision>;
  useConfirmation(nonce: string, ttlMs: number): Promise<boolean>;
  viewDraft(): Promise<Draft | null>;
  updateDraft(change: DraftChange): Promise<DraftUpdate>;
  clearDraft(): Promise<boolean>;
  beginSubmit(): Promise<BeginSubmit>;
  finishSubmit(submitRef: string): Promise<boolean>;
  abortSubmit(submitRef: string): Promise<void>;
}

// The signed-in user's own UserState, named org:<orgId>:user:<userId> from the
// request's verified tenant context. getByName does no I/O: the object is
// reached only when a tool calls one of these methods.
export function userStateFor(namespace: DurableObjectNamespace<UserState>, tenant: Pick<TenantContext, "orgId" | "userId">): UserStateApi {
  const stub = namespace.getByName(tenantObjectName(tenant));
  return {
    takeToken: () => stub.takeToken(),
    useConfirmation: (nonce, ttlMs) => stub.useConfirmation(nonce, ttlMs),
    viewDraft: () => stub.viewDraft(),
    updateDraft: (change) => stub.updateDraft(change),
    clearDraft: () => stub.clearDraft(),
    beginSubmit: () => stub.beginSubmit(),
    finishSubmit: (submitRef) => stub.finishSubmit(submitRef),
    abortSubmit: (submitRef) => stub.abortSubmit(submitRef),
  };
}

// The same objects, for the events code: the subscriptions of one person in one
// company. The company and user come from a verified token, the membership
// table or a checked envelope, never from input.
export function subscriptionsIn(namespace: DurableObjectNamespace<UserState>): SubscriptionsOf {
  return (who) => {
    const stub = namespace.getByName(tenantObjectName(who));
    return {
      isVerified: (url) => stub.isEndpointVerified(url),
      setVerified: (url) => stub.setEndpointVerified(url),
      subscribe: (wanted) => stub.subscribeToEvents(wanted),
      unsubscribe: (id) => stub.unsubscribeFromEvents(id),
      clear: () => stub.clearSubscriptions(),
      enqueue: (events) => stub.enqueueEvents(events),
      claim: (subscriptionId, eventId) => stub.claimDelivery(subscriptionId, eventId),
      report: (subscriptionId, eventId, outcome) => stub.reportDelivery(subscriptionId, eventId, outcome),
    };
  };
}
