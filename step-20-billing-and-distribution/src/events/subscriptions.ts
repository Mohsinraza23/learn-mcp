import type { EventName } from "./definitions";
import type { DeliveryError } from "./webhook";

// One person's webhook subscriptions in one company, in the SQLite storage of
// their own UserState Durable Object (org:<orgId>:user:<userId>). The object's
// name IS the principal: nothing here needs, or takes, a company or user.
//
// For each subscription it also keeps every event's delivery:
//   pending     to be sent, or being sent (lease_until says so)
//   done        the receiver accepted it: a repeated message sends nothing
//   abandoned   given up on after the last try
// That record is what makes delivery safe to repeat, and gives the cursor that
// is safe to hand out: no event before it is still waiting.

export const SUBSCRIPTION_LIMITS = {
  perUser: 10,
  // The longest and shortest time a subscription lives without a refresh.
  maxTtlMs: 24 * 60 * 60 * 1000,
  minTtlMs: 5 * 60 * 1000,
  // How long a URL that passed the handshake stays verified for this user.
  verifiedMs: 24 * 60 * 60 * 1000,
  // After a secret changes, both sign for this long.
  oldSecretMs: 10 * 60 * 1000,
  // A send in progress holds the event this long (lookup + POST take 13 s at
  // most), so a duplicate message can't send it at the same time.
  leaseMs: 25 * 1000,
  // Events keep failing for this long: stop trying until the client refreshes.
  suspendAfterMs: 60 * 60 * 1000,
  // A refresh sends a waiting event again once its queue retries must be over.
  stuckAfterMs: 15 * 60 * 1000,
  // How long "done" is remembered. Queue messages live 24 hours at most here.
  rememberMs: 2 * 24 * 60 * 60 * 1000,
} as const;

export interface NewSubscription {
  id: string;
  name: EventName;
  url: string;
  secret: string;
  ttlMs: number;
  // Where a NEW subscription starts; a refresh keeps its own place.
  startSeq: number;
}

export interface DeliveryStatus {
  active: boolean;
  lastDeliveryAt: string | null;
  lastError: DeliveryError | null;
  failedSince?: string;
}

export type SubscribeResult =
  | { ok: false; max: number }
  | {
      ok: true;
      created: boolean;
      refreshBefore: string;
      // Every event up to here was delivered or given up on.
      safeSeq: number;
      // How delivery was going before this refresh; null for a new one.
      status: DeliveryStatus | null;
      // Events that were left waiting, to send now.
      resend: string[];
    };

export interface QueuedEvent {
  seq: number;
  eventId: string;
  name: string;
}

export interface PendingDelivery {
  subscriptionId: string;
  eventId: string;
}

export type ClaimResult =
  | { state: "send"; url: string; name: string; secrets: string[]; cursorSeq: number }
  // Nothing to send: already sent or given up, no such subscription any more,
  // or paused after long failure. busy: another send of it is under way.
  | { state: "duplicate" | "gone" | "suspended" | "busy" };

export type DeliveryOutcome = { kind: "delivered" } | { kind: "failed"; error: DeliveryError; final: boolean } | { kind: "endpoint_gone" };

// A type, not an interface: sql.exec wants a plain record.
type Row = {
  id: string;
  name: string;
  url: string;
  secret: string;
  old_secret: string | null;
  old_secret_until: number;
  expires_at: number;
  active: number;
  start_seq: number;
  seen_seq: number;
  last_delivery_at: number | null;
  last_error: string | null;
  failed_since: number | null;
};

export class SubscriptionStore {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS event_subscriptions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        old_secret TEXT,
        old_secret_until INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        start_seq INTEGER NOT NULL,
        seen_seq INTEGER NOT NULL,
        last_delivery_at INTEGER,
        last_error TEXT,
        failed_since INTEGER
      );
      CREATE TABLE IF NOT EXISTS event_deliveries (
        subscription_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'abandoned')),
        lease_until INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (subscription_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS verified_endpoints (url TEXT PRIMARY KEY, until INTEGER NOT NULL);
    `);
  }

  isVerified(url: string): boolean {
    this.dropExpired();
    return this.sql.exec("SELECT 1 FROM verified_endpoints WHERE url = ?", url).toArray().length > 0;
  }

  setVerified(url: string): void {
    this.sql.exec("INSERT OR REPLACE INTO verified_endpoints (url, until) VALUES (?, ?)", url, Date.now() + SUBSCRIPTION_LIMITS.verifiedMs);
  }

  subscribe(wanted: NewSubscription): SubscribeResult {
    return this.storage.transactionSync((): SubscribeResult => {
      this.dropExpired();
      const now = Date.now();
      const ttl = Math.min(Math.max(wanted.ttlMs, SUBSCRIPTION_LIMITS.minTtlMs), SUBSCRIPTION_LIMITS.maxTtlMs);
      const expiresAt = now + ttl;
      const refreshBefore = new Date(expiresAt).toISOString();
      const current = this.row(wanted.id);

      if (!current) {
        const { n } = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM event_subscriptions").one();
        if (n >= SUBSCRIPTION_LIMITS.perUser) return { ok: false, max: SUBSCRIPTION_LIMITS.perUser };
        this.sql.exec(
          "INSERT INTO event_subscriptions (id, name, url, secret, expires_at, start_seq, seen_seq) VALUES (?, ?, ?, ?, ?, ?, ?)",
          wanted.id,
          wanted.name,
          wanted.url,
          wanted.secret,
          expiresAt,
          wanted.startSeq,
          wanted.startSeq,
        );
        return { ok: true, created: true, refreshBefore, safeSeq: wanted.startSeq, status: null, resend: [] };
      }

      // A refresh: a new lease of life, the new secret if it changed (the old
      // one still signs for a while), and delivery starts again if paused.
      if (current.secret !== wanted.secret) {
        this.sql.exec(
          "UPDATE event_subscriptions SET secret = ?, old_secret = ?, old_secret_until = ? WHERE id = ?",
          wanted.secret,
          current.secret,
          now + SUBSCRIPTION_LIMITS.oldSecretMs,
          wanted.id,
        );
      }
      this.sql.exec("UPDATE event_subscriptions SET expires_at = ?, active = 1 WHERE id = ?", expiresAt, wanted.id);
      // After a pause, everything waiting goes out now; otherwise only what
      // has waited longer than the queue ever retries.
      const before = current.active ? now - SUBSCRIPTION_LIMITS.stuckAfterMs : now + 1;
      const resend = this.sql
        .exec<{ event_id: string }>(
          "SELECT event_id FROM event_deliveries WHERE subscription_id = ? AND state = 'pending' AND lease_until <= ? AND updated_at < ? ORDER BY seq",
          wanted.id,
          now,
          before,
        )
        .toArray()
        .map((r) => r.event_id);
      return { ok: true, created: false, refreshBefore, safeSeq: this.safeSeq(current), status: statusOf(current), resend };
    });
  }

  unsubscribe(id: string): boolean {
    const had = this.row(id) !== undefined;
    this.remove(id);
    return had;
  }

  // Everything this person has, when they leave the company.
  clear(): void {
    this.storage.transactionSync(() => {
      for (const table of ["event_subscriptions", "event_deliveries", "verified_endpoints"]) this.sql.exec(`DELETE FROM ${table}`);
    });
  }

  // New events of the company, oldest first. Records the ones this person's
  // subscriptions want and returns what is to be sent. Safe to repeat: an
  // event already recorded stays as it is, and one already sent isn't returned.
  enqueue(events: QueuedEvent[]): PendingDelivery[] {
    return this.storage.transactionSync((): PendingDelivery[] => {
      this.dropExpired();
      const now = Date.now();
      const last = Math.max(0, ...events.map((e) => e.seq));
      const toSend: PendingDelivery[] = [];
      for (const sub of this.sql.exec<Row>("SELECT * FROM event_subscriptions").toArray()) {
        for (const event of events) {
          if (event.name !== sub.name || event.seq <= sub.start_seq) continue;
          this.sql.exec(
            "INSERT OR IGNORE INTO event_deliveries (subscription_id, event_id, seq, updated_at) VALUES (?, ?, ?, ?)",
            sub.id,
            event.eventId,
            event.seq,
            now,
          );
          const { state } = this.sql
            .exec<{ state: string }>("SELECT state FROM event_deliveries WHERE subscription_id = ? AND event_id = ?", sub.id, event.eventId)
            .one();
          if (state === "pending" && sub.active) toSend.push({ subscriptionId: sub.id, eventId: event.eventId });
        }
        this.sql.exec("UPDATE event_subscriptions SET seen_seq = max(seen_seq, ?) WHERE id = ?", last, sub.id);
      }
      return toSend;
    });
  }

  // Asks for the right to send one event now. Only one caller gets "send"
  // until it reports back or its lease runs out.
  claim(subscriptionId: string, eventId: string): ClaimResult {
    return this.storage.transactionSync((): ClaimResult => {
      this.dropExpired();
      const now = Date.now();
      const sub = this.row(subscriptionId);
      const [delivery] = this.sql
        .exec<{ seq: number; state: string; lease_until: number }>(
          "SELECT seq, state, lease_until FROM event_deliveries WHERE subscription_id = ? AND event_id = ?",
          subscriptionId,
          eventId,
        )
        .toArray();
      if (!sub || !delivery) return { state: "gone" };
      if (delivery.state !== "pending") return { state: "duplicate" };
      if (!sub.active) return { state: "suspended" };
      if (delivery.lease_until > now) return { state: "busy" };
      this.sql.exec(
        "UPDATE event_deliveries SET lease_until = ?, updated_at = ? WHERE subscription_id = ? AND event_id = ?",
        now + SUBSCRIPTION_LIMITS.leaseMs,
        now,
        subscriptionId,
        eventId,
      );
      // The cursor sent with this event: the event's own place if nothing
      // before it is waiting, or the place before the first one that is.
      const { first } = this.sql
        .exec<{ first: number | null }>("SELECT min(seq) AS first FROM event_deliveries WHERE subscription_id = ? AND state = 'pending' AND seq < ?", subscriptionId, delivery.seq)
        .one();
      const secrets = sub.old_secret && sub.old_secret_until > now ? [sub.secret, sub.old_secret] : [sub.secret];
      return { state: "send", url: sub.url, name: sub.name, secrets, cursorSeq: first === null ? delivery.seq : first - 1 };
    });
  }

  // How the send went. "final": the last try, so the event is given up on.
  report(subscriptionId: string, eventId: string, outcome: DeliveryOutcome): void {
    this.storage.transactionSync(() => {
      const now = Date.now();
      const sub = this.row(subscriptionId);
      if (!sub) return;
      if (outcome.kind === "endpoint_gone") return this.remove(subscriptionId);
      const state = outcome.kind === "delivered" ? "done" : outcome.final ? "abandoned" : "pending";
      this.sql.exec(
        "UPDATE event_deliveries SET state = ?, lease_until = 0, updated_at = ? WHERE subscription_id = ? AND event_id = ?",
        state,
        now,
        subscriptionId,
        eventId,
      );
      if (outcome.kind === "delivered") {
        this.sql.exec("UPDATE event_subscriptions SET last_delivery_at = ?, last_error = NULL, failed_since = NULL WHERE id = ?", now, subscriptionId);
        return;
      }
      const failedSince = sub.failed_since ?? now;
      const active = outcome.final && now - failedSince >= SUBSCRIPTION_LIMITS.suspendAfterMs ? 0 : sub.active;
      this.sql.exec("UPDATE event_subscriptions SET last_error = ?, failed_since = ?, active = ? WHERE id = ?", outcome.error, failedSince, active, subscriptionId);
    });
  }

  // ---- Helpers ----------------------------------------------------------------------

  private row(id: string): Row | undefined {
    return this.sql.exec<Row>("SELECT * FROM event_subscriptions WHERE id = ?", id).toArray()[0];
  }

  private safeSeq(sub: Row): number {
    const { first } = this.sql.exec<{ first: number | null }>("SELECT min(seq) AS first FROM event_deliveries WHERE subscription_id = ? AND state = 'pending'", sub.id).one();
    return first === null ? sub.seen_seq : first - 1;
  }

  private remove(id: string): void {
    this.sql.exec("DELETE FROM event_deliveries WHERE subscription_id = ?", id);
    this.sql.exec("DELETE FROM event_subscriptions WHERE id = ?", id);
  }

  // A subscription not refreshed in time is over. Cleared whenever the object
  // is used, so this needs no alarm (the one alarm belongs to the draft).
  private dropExpired(): void {
    const now = Date.now();
    for (const { id } of this.sql.exec<{ id: string }>("SELECT id FROM event_subscriptions WHERE expires_at <= ?", now).toArray()) this.remove(id);
    this.sql.exec("DELETE FROM verified_endpoints WHERE until <= ?", now);
    this.sql.exec("DELETE FROM event_deliveries WHERE state <> 'pending' AND updated_at <= ?", now - SUBSCRIPTION_LIMITS.rememberMs);
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

function statusOf(row: Row): DeliveryStatus {
  return {
    active: row.active === 1,
    lastDeliveryAt: row.last_delivery_at === null ? null : iso(row.last_delivery_at),
    lastError: row.last_error as DeliveryError | null,
    ...(row.failed_since === null ? {} : { failedSince: iso(row.failed_since) }),
  };
}

// What the rest of the server may ask of one person's subscriptions.
export interface SubscriptionsApi {
  isVerified(url: string): Promise<boolean>;
  setVerified(url: string): Promise<void>;
  subscribe(wanted: NewSubscription): Promise<SubscribeResult>;
  unsubscribe(id: string): Promise<boolean>;
  clear(): Promise<void>;
  enqueue(events: QueuedEvent[]): Promise<PendingDelivery[]>;
  claim(subscriptionId: string, eventId: string): Promise<ClaimResult>;
  report(subscriptionId: string, eventId: string, outcome: DeliveryOutcome): Promise<void>;
}

// Finds a person's subscriptions from a company and a user, both from a
// verified token, the membership table or a checked envelope.
export type SubscriptionsOf = (who: { orgId: string; userId: string }) => SubscriptionsApi;
