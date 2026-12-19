import { z } from "zod";
import { describeError } from "../db";
import { traced } from "../trace";
import { tenantEnvelope, tenantEnvelopeSchema, type TenantContext } from "../tenant";

// The messages of the sales-events queue. Two kinds, for the two stages:
//   publish   "company X has new events in its outbox". The consumer reads
//             them, finds the subscribers and sends one deliver message each.
//   deliver   "send event E to subscription S". One message per subscription,
//             so one slow or broken webhook only ever retries itself.
// A message carries the tenant envelope and IDs, never the payload or the
// webhook's signing secret: those are read again when the message is handled.
//
// In a deliver message the envelope's userId is the SUBSCRIBER: the person the
// delivery acts for, whose membership is checked again right before sending.
export const eventMessageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ v: z.literal(1), kind: z.literal("publish"), envelope: tenantEnvelopeSchema }),
  z.strictObject({
    v: z.literal(1),
    kind: z.literal("deliver"),
    envelope: tenantEnvelopeSchema,
    subscriptionId: z.string().min(1).max(100),
    eventId: z.uuid(),
  }),
]);
export type EventMessage = z.infer<typeof eventMessageSchema>;

// The producer side. The EVENT_QUEUE binding fits it, and tests can pass a
// stand-in.
export interface EventQueue {
  sendBatch(messages: Iterable<MessageSendRequest<EventMessage>>): Promise<unknown>;
}

// Queues take at most 100 messages at a time.
export async function sendEventMessages(queue: EventQueue, messages: EventMessage[]): Promise<void> {
  for (let i = 0; i < messages.length; i += 100) {
    const batch = messages.slice(i, i + 100).map((body) => ({ body, contentType: "json" as const }));
    await traced("queue.send", { "messaging.destination.name": "sales-events", "messaging.batch.message_count": batch.length }, () => queue.sendBatch(batch));
  }
}

// Called right AFTER the transaction that wrote events has committed. It only
// wakes the publisher, so it never throws: the change is saved and its events
// are safe in the outbox, and telling the user their order failed would be
// wrong. If the message is lost, the hourly sweep publishes the events.
export async function announceEvents(queue: EventQueue, who: Pick<TenantContext, "orgId" | "userId" | "requestId">): Promise<void> {
  try {
    await sendEventMessages(queue, [{ v: 1, kind: "publish", envelope: tenantEnvelope(who) }]);
  } catch (error) {
    console.error({ event: "events_announce_failed", requestId: who.requestId, orgId: who.orgId, userId: who.userId, error: describeError(error) });
  }
}
