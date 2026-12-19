import type { Query, ReadQuery } from "../db";
import { createOrder, type NewOrder } from "../sales/create-order";
import { todayUtc, type CreateOrderOutput } from "../sales/schema";
import type { TenantEnvelope } from "../tenant";
import { EVENTS, type EventName } from "./definitions";

// The outbox: the SQL that writes events and reads them back. As everywhere,
// the company ($1) comes from the verified token or the tenant envelope, and
// row-level security enforces it as well.

// ---- Writing: inside the transaction of the change ------------------------------

// Saves an order and its events in ONE transaction: the caller's. If anything
// here throws, the order and its events are both rolled back; if it commits,
// both are there. Nothing is sent from here: a queue message sent before the
// commit could announce an order that never existed.
export async function createOrderWithEvents(query: Query, envelope: TenantEnvelope, order: NewOrder): Promise<CreateOrderOutput> {
  await lockEvents(query, envelope.orgId);
  const created = await createOrder(query, envelope.orgId, order);
  await recordOrderEvents(query, envelope, [created], { announceEach: true });
  return created;
}

// One writer of events at a time per company, until the transaction ends. Two
// things depend on it:
// - seq order is commit order, so a reader never skips an event that commits
//   late with a lower number;
// - two orders that together reach the target can't each miss the other: the
//   second waits here, then sees the first one's sales.
// Taken BEFORE the order is written. Taken after, an order waiting for this
// lock and an import waiting for that order's number would deadlock.
// Transaction-level, because Hyperdrive shares connections: a session lock
// would outlive the request.
export async function lockEvents(query: Query, orgId: string): Promise<void> {
  await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`event_outbox:${orgId}`]);
}

// The events that one or more just-saved orders cause. Needs lockEvents first.
export async function recordOrderEvents(
  query: Query,
  envelope: TenantEnvelope,
  orders: Pick<CreateOrderOutput, "order_ref" | "customer" | "total" | "sale_date">[],
  options: { announceEach: boolean; today?: string },
): Promise<void> {
  if (orders.length === 0) return;
  const { orgId } = envelope;
  const [settings] = await query<{ currency: string }>("SELECT currency FROM company_settings WHERE org_id = $1", [orgId]);
  const currency = settings?.currency ?? null;

  if (options.announceEach) {
    for (const order of orders) {
      const data = { order_ref: order.order_ref, customer_name: order.customer, total: order.total, currency, sale_date: order.sale_date };
      await appendEvent(query, envelope, "order.created", `order.created:${order.order_ref}`, data);
    }
  }

  // Only orders dated in the current month can reach its target.
  const month = (options.today ?? todayUtc()).slice(0, 7);
  const added = orders.filter((order) => order.sale_date.startsWith(month)).map((order) => order.total);
  if (added.length === 0) return;
  const progress = await salesTarget(query, orgId, month, added);
  if (!progress?.just_reached) return;
  await appendEvent(query, envelope, "sales.threshold_reached", `sales.threshold_reached:${month}:${progress.target}`, {
    month,
    total: progress.total,
    threshold: progress.target,
    currency,
  });
}

// Adds one event at the end of the company's stream. The event key makes it
// happen once: a second event with the same key changes nothing.
async function appendEvent(query: Query, envelope: TenantEnvelope, name: EventName, key: string, data: unknown): Promise<void> {
  // Checked against its own schema, so nothing undocumented is ever sent.
  const checked = EVENTS[name].data.parse(data);
  await query(
    `INSERT INTO event_outbox (org_id, seq, event_key, name, data, user_id, request_id)
     SELECT $1, coalesce(max(seq), 0) + 1, $2, $3, $4::jsonb, $5, $6 FROM event_outbox WHERE org_id = $1
     ON CONFLICT (org_id, event_key) DO NOTHING`,
    [envelope.orgId, key, name, JSON.stringify(checked), envelope.userId, envelope.requestId],
  );
}

// ---- The monthly target --------------------------------------------------------------

export interface TargetProgress {
  target: string;
  total: string;
  // Whether the orders whose totals were passed in took the month over it.
  just_reached: boolean;
}

// The company's target and one month's sales, or null if no target is set.
// "added" are totals already included in the month: the month was below the
// target without them, and is at or above it with them. Sums are done by
// Postgres on numeric, so no float rounding decides whether a target is met.
export async function salesTarget(query: ReadQuery, orgId: string, month: string, added: string[] = []): Promise<TargetProgress | null> {
  const [row] = await query<TargetProgress>(
    `WITH month_sales AS (
       SELECT coalesce(sum(l.quantity * l.unit_price), 0) AS total
       FROM sales AS s
       JOIN sale_lines AS l ON l.org_id = s.org_id AND l.sale_id = s.sale_id
       WHERE s.org_id = $1 AND s.sale_date >= $2::date AND s.sale_date < $2::date + interval '1 month'
     ), added AS (
       SELECT coalesce(sum(a), 0) AS total FROM unnest($3::numeric[]) AS a
     )
     SELECT t.monthly_target::text AS target,
            m.total::numeric(14,2)::text AS total,
            (m.total >= t.monthly_target AND m.total - a.total < t.monthly_target) AS just_reached
     FROM company_sales_targets AS t, month_sales AS m, added AS a
     WHERE t.org_id = $1`,
    [orgId, `${month}-01`, added],
  );
  return row ?? null;
}

export async function saveSalesTarget(query: Query, envelope: Pick<TenantEnvelope, "orgId" | "userId">, target: number): Promise<void> {
  // The same lock as the orders, so a target never changes between an order's
  // sum and its event.
  await lockEvents(query, envelope.orgId);
  await query(
    `INSERT INTO company_sales_targets (org_id, monthly_target, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE SET monthly_target = EXCLUDED.monthly_target, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [envelope.orgId, target, envelope.userId],
  );
}

// ---- Reading --------------------------------------------------------------------------

export interface StoredEvent {
  seq: number;
  event_id: string;
  name: EventName;
  occurred_at: string;
  data: Record<string, string | null>;
}

// Sorted by e.seq, the indexed column, not by the converted one below.
// seq is a bigint, which pg returns as text; a company's event count fits a
// JavaScript number easily.
const COLUMNS = `seq::float8 AS seq, event_id::text AS event_id, name, data,
  to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at`;

// The end of the stream: where "from now" starts.
export async function streamHead(query: ReadQuery, orgId: string): Promise<number> {
  const [row] = await query<{ head: number }>("SELECT coalesce(max(seq), 0)::float8 AS head FROM event_outbox WHERE org_id = $1", [orgId]);
  return row?.head ?? 0;
}

// Events of one kind after a position, oldest first, optionally none older
// than maxAgeMs.
export function eventsAfter(query: ReadQuery, orgId: string, name: EventName, after: number, limit: number, maxAgeMs: number | null = null): Promise<StoredEvent[]> {
  return query<StoredEvent>(
    `SELECT ${COLUMNS} FROM event_outbox AS e
     WHERE org_id = $1 AND name = $2 AND seq > $3
       AND ($5::float8 IS NULL OR occurred_at >= now() - $5::float8 * interval '1 millisecond')
     ORDER BY e.seq LIMIT $4`,
    [orgId, name, after, limit, maxAgeMs],
  );
}

// The same, but when there are more than the limit, the NEWEST of them. Still
// returned oldest first.
export async function newestAfter(query: ReadQuery, orgId: string, name: EventName, after: number, limit: number, maxAgeMs: number | null): Promise<StoredEvent[]> {
  const rows = await query<StoredEvent>(
    `SELECT ${COLUMNS} FROM event_outbox AS e
     WHERE org_id = $1 AND name = $2 AND seq > $3
       AND ($5::float8 IS NULL OR occurred_at >= now() - $5::float8 * interval '1 millisecond')
     ORDER BY e.seq DESC LIMIT $4`,
    [orgId, name, after, limit, maxAgeMs],
  );
  return rows.reverse();
}

// Whether maxAgeMs hides events of this kind after a position: the client's
// cursor was too old, and must be told it missed some.
export async function skippedByAge(query: ReadQuery, orgId: string, name: EventName, after: number, maxAgeMs: number): Promise<boolean> {
  const [row] = await query<{ skipped: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM event_outbox WHERE org_id = $1 AND name = $2 AND seq > $3
                    AND occurred_at < now() - $4::float8 * interval '1 millisecond') AS skipped`,
    [orgId, name, after, maxAgeMs],
  );
  return row?.skipped ?? false;
}

export async function readEvent(query: ReadQuery, orgId: string, eventId: string): Promise<StoredEvent | null> {
  const [row] = await query<StoredEvent>(`SELECT ${COLUMNS} FROM event_outbox WHERE org_id = $1 AND event_id = $2`, [orgId, eventId]);
  return row ?? null;
}

// list_recent_events: newest first, before a position (null for the newest).
export function recentEvents(query: ReadQuery, orgId: string, name: EventName | null, limit: number, before: number | null): Promise<StoredEvent[]> {
  return query<StoredEvent>(
    `SELECT ${COLUMNS} FROM event_outbox AS e
     WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) AND ($3::bigint IS NULL OR seq < $3)
     ORDER BY e.seq DESC LIMIT $4`,
    [orgId, name, before, limit],
  );
}

// ---- Publishing --------------------------------------------------------------------------

export function unpublishedEvents(query: ReadQuery, orgId: string, limit: number): Promise<StoredEvent[]> {
  return query<StoredEvent>(`SELECT ${COLUMNS} FROM event_outbox AS e WHERE org_id = $1 AND published_at IS NULL ORDER BY e.seq LIMIT $2`, [orgId, limit]);
}

export async function markPublished(query: Query, orgId: string, eventIds: string[]): Promise<void> {
  await query("UPDATE event_outbox SET published_at = now() WHERE org_id = $1 AND event_id = ANY($2::uuid[]) AND published_at IS NULL", [orgId, eventIds]);
}
