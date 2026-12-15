import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeError } from "../db";
import type { ToolDeps } from "../tools";
import { BadEventCursorError, decodeEventCursor, encodeEventCursor } from "./cursor";
import { eventArguments, EVENTS, EVENT_NAMES, isEventName, type EventName } from "./definitions";
import { sendEventMessages } from "./messages";
import { deliverMessages } from "./publisher";
import { eventsAfter, newestAfter, skippedByAge, streamHead, type StoredEvent } from "./store";
import { SUBSCRIPTION_LIMITS } from "./subscriptions";
import { checkPublicHost, checkWebhookUrl, secretBytes, verifyEndpoint, type DeliveryError } from "./webhook";

// The MCP Events extension (io.modelcontextprotocol/events): how a client
// learns that something happened without being asked.
//   events/list         which events there are, and their payloads
//   events/poll         "anything new since this cursor?"
//   events/subscribe    "POST new ones to this address" (also the refresh)
//   events/unsubscribe  stop
// events/stream (an open connection) is left out on purpose; NOTES.md says why.
// The SDK has no server helper for the extension yet, so these are custom
// request handlers, like the Tasks methods in src/tasks/protocol.ts.
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

// For server/discover. The specification's place is under "extensions". The
// top-level "events" is what ChatGPT reads today: it follows an earlier draft.
export const EVENTS_CAPABILITY = { extensions: { [EVENTS_EXTENSION]: {} }, events: {} };

// The extension's error codes.
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
const CALLBACK_ENDPOINT_ERROR = -32027;
const HEADER_MISMATCH = -32020;

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

const POLL = {
  defaultEvents: 50,
  maxEvents: 100,
  // Once a minute. More often buys little: webhooks are the fast way.
  nextPollMs: 60_000,
};
// The most missed events a new subscription with an old cursor is sent.
const MAX_REPLAY = 100;

// Room for checkWebhookUrl to say what is wrong with a long address, and no more.
const WEBHOOK_URL_CHARS = 4_000;
const cursor = z.string().max(1_000).nullish();
const maxAgeMs = z.number().int().min(0).max(365 * 24 * 60 * 60 * 1000).nullish();
// "arguments" is checked against eventArguments below, after the event's name.
const args = z.record(z.string(), z.unknown()).nullish();

const listParams = z.looseObject({}).optional();
const pollParams = z.looseObject({ name: z.string().max(200), arguments: args, cursor, maxAgeMs, maxEvents: z.number().int().min(1).nullish() });
const subscribeParams = z.looseObject({
  name: z.string().max(200),
  arguments: args,
  delivery: z.looseObject({ mode: z.string().max(50), url: z.string().max(WEBHOOK_URL_CHARS), secret: z.string().max(200) }),
  cursor,
  maxAgeMs,
  ttlMs: z.number().int().min(0).nullish(),
});
const unsubscribeParams = z.looseObject({ name: z.string().max(200), arguments: args, delivery: z.looseObject({ url: z.string().max(WEBHOOK_URL_CHARS) }) });

export function registerEventMethods(server: McpServer, deps: ToolDeps): void {
  const { tenant, database, userState, events } = deps;

  // The shared part of every method: one log line, and no detail of an
  // unexpected failure to the client.
  function method<S extends z.ZodType>(name: string, params: S, work: (input: z.infer<S>) => Promise<Record<string, unknown>>): void {
    server.server.setRequestHandler(name, { params }, async (input) => {
      const started = Date.now();
      const line = (outcome: string, error?: Record<string, string>) => ({
        event: "events_call",
        requestId: tenant.requestId,
        orgId: tenant.orgId,
        userId: tenant.userId,
        method: name,
        outcome,
        durationMs: Date.now() - started,
        ...(error ? { error } : {}),
      });
      try {
        const result = await work(input as z.infer<S>);
        console.log(line("ok"));
        return result;
      } catch (error) {
        if (error instanceof ProtocolError) {
          console.log(line("refused"));
          throw error;
        }
        console.error(line("failed", describeError(error)));
        throw new ProtocolError(ProtocolErrorCode.InternalError, "The Stockroom server could not handle this events request. Try again in a few seconds.");
      }
    });
  }

  function eventFrom(name: string, given: Record<string, unknown> | null | undefined): EventName {
    if (!isEventName(name)) {
      throw new ProtocolError(NOT_FOUND, `There is no event named ${JSON.stringify(name.slice(0, 60))}. Events: ${EVENT_NAMES.join(", ")}.`, { kind: "event" });
    }
    // No arguments at all, so a company or user named here is refused. The
    // company is always the one this connection was made for.
    if (!eventArguments.safeParse(given ?? {}).success) throw invalid(`${name} takes no arguments. Events always come from the company you connected to.`);
    return name;
  }

  function positionOf(text: string): number {
    try {
      return decodeEventCursor(text, tenant);
    } catch (error) {
      if (error instanceof BadEventCursorError) throw invalid("cursor is not one this connection was given. Send cursor: null to start from now.");
      throw error;
    }
  }

  // ---- events/list ----------------------------------------------------------------

  method("events/list", listParams, async () => ({
    resultType: "complete",
    events: EVENT_NAMES.map((name) => ({
      name,
      title: EVENTS[name].title,
      description: EVENTS[name].description,
      delivery: ["poll", "webhook"],
      inputSchema: z.toJSONSchema(eventArguments),
      payloadSchema: z.toJSONSchema(EVENTS[name].data),
    })),
  }));

  // ---- events/poll ------------------------------------------------------------------

  method("events/poll", pollParams, async (input) => {
    const name = eventFrom(input.name, input.arguments);
    const from = typeof input.cursor === "string" ? positionOf(input.cursor) : null;
    const limit = Math.min(input.maxEvents ?? POLL.defaultEvents, POLL.maxEvents);

    const page = await database.forTenant(tenant, async (query) => {
      // The end of the stream first, then the events: one that commits in
      // between is at worst returned now and again next time, never skipped.
      const head = await streamHead(query, tenant.orgId);
      // No cursor: start from now. No old events, only the place to go on from.
      if (from === null) return { found: [] as StoredEvent[], next: head, hasMore: false, truncated: false };
      const found = await eventsAfter(query, tenant.orgId, name, from, limit + 1, input.maxAgeMs ?? null);
      const truncated = input.maxAgeMs != null && (await skippedByAge(query, tenant.orgId, name, from, input.maxAgeMs));
      const hasMore = found.length > limit;
      const page = found.slice(0, limit);
      const last = page.at(-1)?.seq ?? from;
      // With nothing left, the cursor moves to the end of the stream, past
      // events of the other kind too.
      return { found: page, next: hasMore ? last : Math.max(last, head), hasMore, truncated };
    });

    return {
      resultType: "complete",
      events: page.found.map((e) => ({ eventId: e.event_id, name: e.name, timestamp: e.occurred_at, data: e.data })),
      cursor: encodeEventCursor(tenant, page.next),
      truncated: page.truncated,
      hasMore: page.hasMore,
      nextPollMs: POLL.nextPollMs,
    };
  });

  // ---- events/subscribe ----------------------------------------------------------------

  method("events/subscribe", subscribeParams, async (input) => {
    const name = eventFrom(input.name, input.arguments);
    const { delivery } = input;
    if (delivery.mode !== "webhook") {
      throw new ProtocolError(UNSUPPORTED, "events/subscribe only offers webhook delivery. Use events/poll to poll.", { feature: "deliveryMode", value: delivery.mode });
    }
    if (!secretBytes(delivery.secret)) throw invalid('delivery.secret must be "whsec_" followed by the base64 of 24 to 64 random bytes.');
    const target = checkWebhookUrl(delivery.url, events.ownHost);
    if (!target.ok) throw invalid(target.reason);
    const from = typeof input.cursor === "string" ? positionOf(input.cursor) : null;

    // It makes this server contact an address the client chose, so it counts
    // as a write, against the same per-user limit as the write tools.
    const token = await userState.takeToken();
    if (!token.ok) {
      const seconds = Math.ceil(token.retryAfterMs / 1000);
      throw new ProtocolError(RESOURCE_EXHAUSTED, `Too many changes in one minute. Try again in ${seconds} second(s).`, { limit: "changesPerMinute", max: token.limit });
    }

    const id = await subscriptionId(tenant, target.url, name);
    const mine = events.subscriptionsOf(tenant);

    // Nothing is stored until the address has proved it wants our events.
    if (!(await mine.isVerified(target.url))) {
      const verified = await verifyEndpoint(target.url, id, delivery.secret);
      if (!verified.ok) throw callbackError(verified.error);
      await mine.setVerified(target.url);
    } else {
      // Already proved, but the name may point somewhere else by now.
      const host = await checkPublicHost(target.host);
      if (!host.ok) throw callbackError(host.error);
    }

    // Saved first, with its starting place, and only then are the events after
    // that place read. The other way round, an event committed in between
    // would be missed by both.
    const head = await database.forTenant(tenant, (query) => streamHead(query, tenant.orgId));
    const startSeq = from === null ? head : Math.min(from, head);
    const saved = await mine.subscribe({ id, name, url: target.url, secret: delivery.secret, ttlMs: input.ttlMs ?? SUBSCRIPTION_LIMITS.maxTtlMs, startSeq });
    if (!saved.ok) {
      throw new ProtocolError(RESOURCE_EXHAUSTED, `You already have ${saved.max} webhook subscriptions here, the most allowed. Remove one with events/unsubscribe first.`, {
        limit: "subscriptions",
        max: saved.max,
      });
    }

    let pending = saved.resend.map((eventId) => ({ subscriptionId: id, eventId }));
    let truncated = false;
    if (saved.created) {
      const age = input.maxAgeMs ?? null;
      const missed = await database.forTenant(tenant, async (query) => ({
        list: await newestAfter(query, tenant.orgId, name, startSeq, MAX_REPLAY + 1, age),
        tooOld: age !== null && (await skippedByAge(query, tenant.orgId, name, startSeq, age)),
      }));
      // More than we replay: only the newest are sent, and the client is told
      // that it missed some. They can still be read with events/poll.
      truncated = missed.tooOld || missed.list.length > MAX_REPLAY;
      const replay = missed.list.slice(-MAX_REPLAY);
      if (replay.length > 0) {
        const all = await mine.enqueue(replay.map((e) => ({ seq: e.seq, eventId: e.event_id, name: e.name })));
        pending = all.filter((p) => p.subscriptionId === id);
      }
    }
    await sendEventMessages(events.queue, deliverMessages(tenant, pending));

    return {
      resultType: "complete",
      id,
      refreshBefore: saved.refreshBefore,
      cursor: encodeEventCursor(tenant, saved.safeSeq),
      truncated,
      ...(saved.status ? { deliveryStatus: saved.status } : {}),
    };
  });

  // ---- events/unsubscribe ------------------------------------------------------------------

  // Asking twice is fine: the answer is the same empty result, so a client
  // that lost our first answer can simply ask again.
  method("events/unsubscribe", unsubscribeParams, async (input) => {
    const name = eventFrom(input.name, input.arguments);
    const target = checkWebhookUrl(input.delivery.url, events.ownHost);
    if (!target.ok) throw invalid(target.reason);
    await events.subscriptionsOf(tenant).unsubscribe(await subscriptionId(tenant, target.url, name));
    return { resultType: "complete" };
  });
}

const callbackError = (reason: DeliveryError) =>
  new ProtocolError(
    CALLBACK_ENDPOINT_ERROR,
    reason === "challenge_failed"
      ? "delivery.url answered, but did not send the challenge back, so nothing was subscribed."
      : "delivery.url could not be reached safely, so nothing was subscribed.",
    { reason },
  );

// The subscription's ID: always the same for the same person, company, address
// and event, so subscribing twice is one subscription. It is a label for the
// receiver, not a key: no method takes it as input.
export async function subscriptionId(who: { orgId: string; userId: string }, url: string, name: EventName): Promise<string> {
  // The last part is the event's arguments, of which there are none.
  const key = new TextEncoder().encode(JSON.stringify([who.orgId, who.userId, url, name, {}]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  return `sub_${[...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// ---- The Mcp-Name header ---------------------------------------------------------------------

const NAMED_METHODS = ["events/poll", "events/subscribe", "events/unsubscribe"];

// On 2026-07-28, these methods repeat the event's name in the Mcp-Name header,
// so that a proxy can route or block by it without reading the body. A header
// that says something else than the body is refused (400): otherwise a proxy
// could be told one name and the server another. The SDK checks this for the
// core methods only, so src/index.ts calls this for ours.
export async function eventHeaderProblem(request: Request): Promise<Response | null> {
  if (request.headers.get("MCP-Protocol-Version") !== "2026-07-28" || !NAMED_METHODS.includes(request.headers.get("Mcp-Method") ?? "")) return null;
  let body: { id?: unknown; params?: { name?: unknown } } | null;
  try {
    body = await request.clone().json();
  } catch {
    return null; // not JSON: the SDK's own error is better
  }
  if (typeof body?.params?.name !== "string" || request.headers.get("Mcp-Name") === body.params.name) return null;
  const id = typeof body.id === "string" || typeof body.id === "number" ? body.id : null;
  return Response.json({ jsonrpc: "2.0", id, error: { code: HEADER_MISMATCH, message: "The Mcp-Name header must be the event name in params.name." } }, { status: 400 });
}
