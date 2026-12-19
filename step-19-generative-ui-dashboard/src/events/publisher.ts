import { SERVICE } from "../audit";
import { currentRole, routedTenant } from "../authority";
import { describeError } from "../db";
import { retryDelaySeconds, type QueueMessage } from "../imports/consumer";
import type { TenantEnvelope } from "../tenant";
import type { TenantDatabase } from "../tenant-router";
import { encodeEventCursor } from "./cursor";
import { eventMessageSchema, sendEventMessages, type EventMessage, type EventQueue } from "./messages";
import { markPublished, readEvent, unpublishedEvents } from "./store";
import type { PendingDelivery, SubscriptionsOf } from "./subscriptions";
import { sendSigned } from "./webhook";
import { traced } from "../trace";

// The other half of the outbox (step 15): from a committed event to each
// subscriber's webhook. queue() and scheduled() in src/index.ts call this.
//
//   order saved --commit--> outbox row --"publish" message--> publishCompany
//                                                                  | one "deliver" message per subscription
//                                                                  v
//                                                             deliverEvent --signed POST--> the client
//
// Every step may run twice (queues deliver at least once), and each one is
// built so a repeat does nothing new:
//   publish   an event is marked published only after its messages are queued.
//             A crash in between queues them again; the subscriber's record
//             of each delivery then stops the second send.
//   deliver   the subscriber's Durable Object hands the right to send one
//             event to one caller at a time, and remembers what was accepted.
// One gap can't be closed from here: if the receiver accepts an event and we
// crash before writing that down, it is sent again. It carries the same
// webhook-id, so the receiver drops it.

export interface PublisherDeps {
  authDb: D1Database;
  database: TenantDatabase;
  queue: EventQueue;
  subscriptionsOf: SubscriptionsOf;
}

// One try and four retries (maxRetries in cloudflare.config.ts): after 30 s, 1, 2
// and 4 minutes. Then the event is given up on for that subscription; the
// client can still read it with events/poll or list_recent_events.
export const MAX_SEND_ATTEMPTS = 5;
// How many events one read of the outbox takes.
const PUBLISH_PAGE = 50;
// How many people's Durable Objects to ask at once.
const FAN_OUT_WIDTH = 10;

// ---- The queue consumer --------------------------------------------------------------

export async function consumeEvents(messages: readonly QueueMessage[], deps: PublisherDeps): Promise<void> {
  // Side by side, so one slow webhook doesn't hold up the others in the batch.
  await Promise.all(
    messages.map(async (message) => {
      const parsed = eventMessageSchema.safeParse(message.body);
      // Retrying a message we can't read would never help.
      if (!parsed.success) return done(message, null, "malformed");
      const body = parsed.data;
      try {
        // A queue message starts a trace of its own, so the request ID is what
        // ties it to the tool call behind it.
        const attributes = { "messaging.destination.name": "sales-events", "app.kind": body.kind, "app.attempts": message.attempts, "app.org_id": body.envelope.orgId, "app.request_id": body.envelope.requestId };
        const outcome = await traced("queue.message", attributes, async (span) => {
          const outcome = body.kind === "deliver" ? await deliverEvent(body, message.attempts, deps) : (await publishCompany(body.envelope, deps)) > 0 ? "published" : "nothing_new";
          span.setAttributes({ "app.outcome": outcome });
          return outcome;
        });
        if (outcome !== "retry" && outcome !== "busy") return done(message, body, outcome);
        log(message, body, outcome);
        message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      } catch (error) {
        // Our own trouble (Neon asleep, D1 not answering), not the receiver's.
        log(message, body, "failed", describeError(error));
        message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      }
    }),
  );
}

// After the last retry. Nothing is lost by dropping the message here: an
// unpublished event is still in the outbox for the next sweep, and an unsent
// delivery is still "pending" for the client's next refresh. The log line is
// what tells us something is wrong.
export function consumeEventDeadLetters(messages: readonly QueueMessage[]): void {
  for (const message of messages) {
    const parsed = eventMessageSchema.safeParse(message.body);
    log(message, parsed.success ? parsed.data : null, "gave_up", { kind: "dead_letter" });
    message.ack();
  }
}

// ---- Stage 1: publish --------------------------------------------------------------------

// Publishes everything waiting in one company's outbox. Returns how many
// events. The person who caused an event needs no check here: the change is
// committed, so the event is a fact about the company, whoever caused it.
export async function publishCompany(envelope: TenantEnvelope, deps: PublisherDeps): Promise<number> {
  const { orgId, requestId } = envelope;
  const tenant = await routedTenant(deps.authDb, orgId);
  let total = 0;
  for (;;) {
    const events = await deps.database.forTenant(tenant, (query) => unpublishedEvents(query, orgId, PUBLISH_PAGE));
    if (events.length === 0) return total;

    // Who is in this company RIGHT NOW. Subscriptions live in each person's own
    // object, so we ask every current member's object, and only theirs: a
    // removed person's is never asked, and no other company's can be.
    const members = await currentMembers(deps.authDb, orgId);
    const queued = events.map((e) => ({ seq: e.seq, eventId: e.event_id, name: e.name }));
    const deliveries: EventMessage[] = [];
    for (let i = 0; i < members.length; i += FAN_OUT_WIDTH) {
      const found = await Promise.all(
        members.slice(i, i + FAN_OUT_WIDTH).map(async (userId) => ({ userId, pending: await deps.subscriptionsOf({ orgId, userId }).enqueue(queued) })),
      );
      for (const { userId, pending } of found) deliveries.push(...deliverMessages({ orgId, userId, requestId }, pending));
    }
    await sendEventMessages(deps.queue, deliveries);

    const ids = events.map((e) => e.event_id);
    await deps.database.forTenant(tenant, (query) => markPublished(query, orgId, ids), { write: true });
    total += events.length;
  }
}

// The messages that send these events to one subscriber.
export function deliverMessages(subscriber: TenantEnvelope, pending: PendingDelivery[]): EventMessage[] {
  const envelope = { orgId: subscriber.orgId, userId: subscriber.userId, requestId: subscriber.requestId };
  return pending.map(({ subscriptionId, eventId }) => ({ v: 1, kind: "deliver", envelope, subscriptionId, eventId }));
}

async function currentMembers(authDb: D1Database, orgId: string): Promise<string[]> {
  const { results } = await authDb.prepare('SELECT DISTINCT "userId" FROM "member" WHERE "organizationId" = ?1').bind(orgId).all<{ userId: string }>();
  return results.map((r) => r.userId);
}

// ---- Stage 2: deliver --------------------------------------------------------------------

export type DeliverOutcome = "delivered" | "not_a_member" | "duplicate" | "gone" | "suspended" | "busy" | "retry" | "abandoned" | "endpoint_gone";

export async function deliverEvent(message: Extract<EventMessage, { kind: "deliver" }>, attempt: number, deps: PublisherDeps): Promise<DeliverOutcome> {
  const { envelope, subscriptionId, eventId } = message;
  const { orgId, userId } = envelope;
  const subscriptions = deps.subscriptionsOf(envelope);

  // Sending company data out is the consequential action here, so the
  // subscriber's membership is read again now, before every single try. They
  // may have been removed since the event was queued.
  if ((await currentRole(deps.authDb, envelope)) === null) {
    await subscriptions.clear();
    return "not_a_member";
  }

  const claim = await subscriptions.claim(subscriptionId, eventId);
  if (claim.state !== "send") return claim.state;

  // From the subscriber's own company, under its row-level security: an event
  // ID from any other company finds nothing.
  const tenant = await routedTenant(deps.authDb, orgId);
  const event = await deps.database.forTenant(tenant, (query) => readEvent(query, orgId, eventId));
  if (!event || event.name !== claim.name) return "gone";

  const result = await sendSigned({
    url: claim.url,
    webhookId: event.event_id,
    subscriptionId,
    secrets: claim.secrets,
    body: JSON.stringify({
      eventId: event.event_id,
      name: event.name,
      timestamp: event.occurred_at,
      data: event.data,
      cursor: encodeEventCursor({ orgId, userId }, claim.cursorSeq),
    }),
  });

  if (result.ok) {
    await subscriptions.report(subscriptionId, eventId, { kind: "delivered" });
    return "delivered";
  }
  // 410 Gone: the receiver says this address is finished for good.
  if (result.status === 410) {
    await subscriptions.report(subscriptionId, eventId, { kind: "endpoint_gone" });
    return "endpoint_gone";
  }
  // 413 Too Large: the same body would be refused every time.
  const final = attempt >= MAX_SEND_ATTEMPTS || result.status === 413;
  await subscriptions.report(subscriptionId, eventId, { kind: "failed", error: result.error, final });
  return final ? "abandoned" : "retry";
}

// ---- The hourly sweep ------------------------------------------------------------------------

// The safety net for a "publish" message that was never queued, or ran out of
// retries: wakes the publisher for every company. It reads no business data
// itself; each company's message opens only that company's outbox. No person is
// behind it, so it names itself as the sender, a service with no membership.
// It is handed no database at all (see the type below): queueing a wake-up is
// the most it can do.
export const SWEEP_IDENTITY = SERVICE.eventSweep;

export async function sweepEvents(deps: Pick<PublisherDeps, "authDb" | "queue">): Promise<number> {
  const { results } = await deps.authDb.prepare('SELECT "id" FROM "organization"').all<{ id: string }>();
  const requestId = crypto.randomUUID();
  await sendEventMessages(
    deps.queue,
    results.map(({ id }) => ({ v: 1, kind: "publish", envelope: { orgId: id, userId: SWEEP_IDENTITY, requestId } })),
  );
  console.log({ event: "events_sweep", requestId, companies: results.length });
  return results.length;
}

// ---- Logging -----------------------------------------------------------------------------------

function done(message: QueueMessage, body: EventMessage | null, outcome: string): void {
  log(message, body, outcome);
  message.ack();
}

// One line per message: who, which event and what happened. Never the payload,
// the webhook's address or its secret.
function log(message: QueueMessage, body: EventMessage | null, outcome: string, error?: Record<string, string>): void {
  const line = {
    event: "event_message",
    kind: body?.kind ?? null,
    messageId: message.id,
    attempts: message.attempts,
    orgId: body?.envelope.orgId ?? null,
    userId: body?.envelope.userId ?? null,
    requestId: body?.envelope.requestId ?? null,
    ...(body?.kind === "deliver" ? { subscriptionId: body.subscriptionId, eventId: body.eventId } : {}),
    outcome,
    ...(error ? { error } : {}),
  };
  if (error) console.error(line);
  else console.log(line);
}
