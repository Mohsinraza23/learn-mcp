import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

// UserState: one Durable Object per signed-in user in one company (step 11).
//
// What it holds: state that must be exact across tool calls but doesn't
// belong in the business database. In the clean base that is the timestamps
// of the user's recent write-tool calls (the rate limit) and the
// confirmations they have already used (step 16), and their purchase-order
// draft (step 21, extra 1 in NOTES.md, section 6), built over several messages
// and from the reorder form. Step 20's draft sales order and webhook
// subscriptions are gone.
//
// Why a Durable Object: Cloudflare runs at most one copy of an object for each
// name, anywhere in the world, and every request for that name reaches it.
// Its methods below make no `await` between reading and writing their own
// storage, so two calls can never interleave inside one of them. KV can be a
// minute out of date, and an in-memory variable in the Worker would differ per
// copy.
//
// The name: org:<orgId>:user:<userId>, built by tenantObjectName() from the
// verified tenant context only (userStateFor below). Never from tool input:
// a name from input could reach another user's or company's object.
//
// The /mcp handler stays stateless (createMcpHandler): this object holds
// application state for a person, not an MCP session.

// At most this many write-tool calls per user per minute (sliding window).
export const RATE_LIMIT = { calls: 20, windowMs: 60_000 } as const;

export type RateDecision =
  | { ok: true; remaining: number }
  | { ok: false; retryAfterMs: number; limit: number; windowMs: number };

export class UserState extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // The object's own SQLite database. sql.exec is synchronous, so the tables
    // exist before any method below can run. A new table needs no change to
    // the class's export in cloudflare.config.ts: that is only for new or
    // renamed classes.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS rate_hits (at_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS used_confirmations (nonce TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS draft (
        only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
        draft_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        supplier_id TEXT
      );
      CREATE TABLE IF NOT EXISTS draft_lines (
        line_no INTEGER NOT NULL,
        sku TEXT PRIMARY KEY,
        quantity INTEGER NOT NULL CHECK (quantity > 0)
      );
    `);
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

  // ---- Purchase-order draft (step 21) -----------------------------------------------

  draftRead(): DraftState {
    const head = this.sql.exec<{ draft_id: string; version: number; supplier_id: string | null }>("SELECT draft_id, version, supplier_id FROM draft").toArray()[0];
    const lines = this.sql.exec<{ sku: string; quantity: number }>("SELECT sku, quantity FROM draft_lines ORDER BY line_no").toArray();
    return { draftId: head?.draft_id ?? null, version: head?.version ?? 0, supplierId: head?.supplier_id ?? null, lines: lines.map((l) => ({ sku: l.sku, quantity: l.quantity })) };
  }

  // One synchronous transaction: two quick messages ("add 20 pens", "make it
  // 30") are applied one after the other, and neither is lost.
  draftChange(change: DraftChange): DraftChangeResult {
    try {
      return this.applyDraftChange(change);
    } catch (error) {
      if (error instanceof TooManyLines) return { ok: false, reason: "too_many_lines" };
      throw error;
    }
  }

  private applyDraftChange(change: DraftChange): DraftChangeResult {
    return this.ctx.storage.transactionSync((): DraftChangeResult => {
      const current = this.draftRead();
      if (current.supplierId !== null && current.lines.length > 0 && current.supplierId !== change.supplierId) {
        return { ok: false, reason: "other_supplier" };
      }
      let nextLine = this.sql.exec<{ n: number }>("SELECT COALESCE(max(line_no), 0) AS n FROM draft_lines").one().n;
      for (const { sku, quantity } of change.lines) {
        const had = current.lines.find((line) => line.sku === sku)?.quantity ?? 0;
        const wanted = change.mode === "add" ? had + quantity : quantity;
        if (wanted <= 0) {
          this.sql.exec("DELETE FROM draft_lines WHERE sku = ?", sku);
        } else if (had > 0) {
          this.sql.exec("UPDATE draft_lines SET quantity = ? WHERE sku = ?", wanted, sku);
        } else {
          nextLine += 1;
          this.sql.exec("INSERT INTO draft_lines (line_no, sku, quantity) VALUES (?, ?, ?)", nextLine, sku, wanted);
        }
      }
      const count = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM draft_lines").one().n;
      // Throwing undoes the whole change: the draft stays as it was.
      if (count > DRAFT_MAX_LINES) throw new TooManyLines();
      const draftId = current.draftId ?? crypto.randomUUID();
      this.sql.exec(
        `INSERT INTO draft (only_row, draft_id, version, supplier_id) VALUES (1, ?, ?, ?)
         ON CONFLICT (only_row) DO UPDATE SET version = excluded.version, supplier_id = excluded.supplier_id`,
        draftId,
        current.version + 1,
        count === 0 ? null : change.supplierId,
      );
      return { ok: true, draft: this.draftRead() };
    });
  }

  draftClear(version?: number): boolean {
    return this.ctx.storage.transactionSync(() => {
      const current = this.draftRead();
      if (version !== undefined && current.version !== version) return false;
      this.sql.exec("DELETE FROM draft_lines");
      // A new draft gets a new ID, so its submits never match this one's order.
      this.sql.exec("DELETE FROM draft");
      return true;
    });
  }
}

class TooManyLines extends Error {}

// ---- The purchase-order draft (step 21) ---------------------------------------------
//
// The draft keeps only what the user chose: the supplier and, per SKU, a
// quantity. Names, costs and stock are read from Neon each time it is shown,
// so the draft can't hold a stale price. Every change bumps `version`, and
// draftId + version is the reference submit_po_draft saves with the order: a
// retried submit of the SAME draft finds its order instead of making a second
// one, and clearing after a submit only clears that very version.

export const DRAFT_MAX_LINES = 50;

export interface DraftState {
  draftId: string | null;
  version: number;
  supplierId: string | null;
  lines: { sku: string; quantity: number }[];
}

export interface DraftChange {
  // The supplier the lines are for (the draft's supplier must match).
  supplierId: string;
  // quantity is the new quantity (mode "set", 0 removes the line) or how many
  // to add (mode "add").
  lines: { sku: string; quantity: number }[];
  mode: "set" | "add";
}

export type DraftChangeResult = { ok: true; draft: DraftState } | { ok: false; reason: "other_supplier" | "too_many_lines" };

// What the tools may ask of the user's object. An interface, so tests that
// build the server directly can pass a stand-in.
export interface UserStateApi {
  takeToken(): Promise<RateDecision>;
  useConfirmation(nonce: string, ttlMs: number): Promise<boolean>;
  draftRead(): Promise<DraftState>;
  draftChange(change: DraftChange): Promise<DraftChangeResult>;
  // Empties the draft. With a version, only if the draft is still that version
  // (false otherwise: it changed since it was read).
  draftClear(version?: number): Promise<boolean>;
}

// The signed-in user's own UserState, named org:<orgId>:user:<userId> from the
// request's verified tenant context. getByName does no I/O: the object is
// reached only when a tool calls one of these methods.
export function userStateFor(namespace: DurableObjectNamespace<UserState>, tenant: Pick<TenantContext, "orgId" | "userId">): UserStateApi {
  const stub = namespace.getByName(tenantObjectName(tenant));
  return {
    takeToken: () => stub.takeToken(),
    useConfirmation: (nonce, ttlMs) => stub.useConfirmation(nonce, ttlMs),
    draftRead: () => stub.draftRead(),
    draftChange: (change) => stub.draftChange(change),
    draftClear: (version) => stub.draftClear(version),
  };
}
