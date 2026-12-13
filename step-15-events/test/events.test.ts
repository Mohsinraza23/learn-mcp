import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { neonDatabase } from "../src/db";
import { encodeEventCursor } from "../src/events/cursor";
import { announceEvents, type EventMessage, type EventQueue } from "../src/events/messages";
import { EVENTS_EXTENSION } from "../src/events/protocol";
import { consumeEventDeadLetters, consumeEvents, deliverEvent, MAX_SEND_ATTEMPTS, publishCompany, sweepEvents, type PublisherDeps } from "../src/events/publisher";
import { createOrderWithEvents, saveSalesTarget, type StoredEvent } from "../src/events/store";
import { SUBSCRIPTION_LIMITS } from "../src/events/subscriptions";
import { processImportMessage } from "../src/imports/consumer";
import { createImport } from "../src/imports/store";
import { todayUtc } from "../src/sales/schema";
import { tenantObjectName } from "../src/tenant";
import { dedicatedDatabasesFrom, tenantRouter } from "../src/tenant-router";
import { subscriptionsIn } from "../src/user-state";
import { fakeNetwork, newSecret, signedBy, type FakeNetwork } from "./fake-network";
import { connectNewUser, connectToCompany, mcpRequest } from "./helpers";
import { ownerRows } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// Events (step 15): the outbox, the Events methods, webhook delivery and the
// fallback tool, with a real Neon test database, real tokens and real Durable
// Objects. Only the Internet is fake (test/fake-network.ts).
//
// Most delivery tests call the publisher's two stages directly with a queue
// that only collects messages, so the order of things is fixed: "queue it,
// remove the member, then deliver it". The last block uses the real local queue.
//
// Each company is a copy of Harbor Street Supplies: a Stapler costs 8.50 and
// a Desk organizer 18.00, and it has no sales in the current month.

type User = Awaited<ReturnType<typeof connectNewUser>>;
type Answer = { status: number; result?: Record<string, any>; error?: { code: number; message: string; data?: any } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- results vary by method
type Deliver = Extract<EventMessage, { kind: "deliver" }>;

const LONG = 120_000;
const BILAL = "bilal.ahmed@example.com";
const MONTH = todayUtc().slice(0, 7);

const owners: User[] = [];
async function newCompany(): Promise<User> {
  const owner = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", owner.orgId);
  owners.push(owner);
  return owner;
}
afterAll(async () => {
  for (const owner of owners) await deleteCompanyData(owner.orgId);
}, LONG);

async function colleague(owner: User, role: "admin" | "member"): Promise<User> {
  const person = await connectNewUser();
  await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), owner.orgId, person.userId, role, new Date().toISOString())
    .run();
  return { ...person, orgId: owner.orgId, accessToken: await connectToCompany(person.browser, owner.orgId) };
}
const removeInD1 = (user: User) => env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(user.userId, user.orgId).run();

// ---- The pieces the Worker uses ---------------------------------------------------

const router = () => tenantRouter(neonDatabase(env.HYPERDRIVE.connectionString), dedicatedDatabasesFrom(env));
const shared = (orgId: string) => ({ orgId, tier: "shared" as const, databaseBinding: null });
const envelopeOf = (user: User) => ({ orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() });
const subscriptionsOf = subscriptionsIn(env.USER_STATE);

// A queue that only collects.
function collector() {
  const messages: EventMessage[] = [];
  const queue: EventQueue = {
    sendBatch: (batch) => {
      for (const { body } of batch) messages.push(body);
      return Promise.resolve();
    },
  };
  return { messages, queue };
}
function publisher() {
  const { messages, queue } = collector();
  const deps: PublisherDeps = { authDb: env.AUTH_DB, database: router(), queue, subscriptionsOf };
  return { messages, deps, deliveries: () => messages.filter((m): m is Deliver => m.kind === "deliver") };
}

const order = (ref: string, quantity = 1, saleDate = todayUtc(), product = "Desk organizer") => ({ orderRef: ref, saleDate, customerEmail: BILAL, lines: [{ product, quantity }] });
// Saves an order and its events, as create_order does, but wakes no publisher.
const save = (user: User, wanted: ReturnType<typeof order>) => router().forTenant(shared(user.orgId), (query) => createOrderWithEvents(query, envelopeOf(user), wanted), { write: true });
const setTarget = (user: User, target: number) => router().forTenant(shared(user.orgId), (query) => saveSalesTarget(query, user, target), { write: true });

type OutboxRow = Pick<StoredEvent, "seq" | "event_id" | "name" | "data"> & { user_id: string; published: boolean };
const outbox = (user: User) =>
  ownerRows<OutboxRow>("SELECT seq::int AS seq, event_id::text AS event_id, name, data, user_id, published_at IS NOT NULL AS published FROM event_outbox WHERE org_id = $1 ORDER BY seq", [user.orgId]);
const reached = async (user: User) => (await outbox(user)).filter((e) => e.name === "sales.threshold_reached");

// ---- Through /mcp --------------------------------------------------------------------

async function send(user: User, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Answer> {
  const response = await mcpRequest(user.accessToken, method, params, false, headers);
  const body = (await response.json().catch(() => ({}))) as Omit<Answer, "status">;
  return { status: response.status, result: body.result, error: body.error };
}
const callTool = (user: User, name: string, args: Record<string, unknown> = {}) => send(user, "tools/call", { name, arguments: args });
const poll = (user: User, cursor: string | null, extra: Record<string, unknown> = {}) => send(user, "events/poll", { name: "order.created", arguments: {}, cursor, ...extra });
const subscribe = (user: User, url: string, secret: string, extra: Record<string, unknown> = {}) =>
  send(user, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null, ...extra });

let network: FakeNetwork;
beforeEach(() => {
  network = fakeNetwork();
});
afterEach(() => vi.restoreAllMocks());

// ---- The outbox ---------------------------------------------------------------------------

describe("the outbox", () => {
  it("gets one small order.created event with the order, and none for a repeated order number", async () => {
    const owner = await newCompany();
    await save(owner, order("EV-1", 3));
    await expect(save(owner, order("EV-1", 3))).rejects.toThrow(/already exists/);
    const events = await outbox(owner);
    expect(events).toEqual([
      {
        seq: 1,
        event_id: expect.any(String),
        name: "order.created",
        // Harbor's settings say PKR. No email, no lines, no IDs.
        data: { order_ref: "EV-1", customer_name: "Bilal Ahmed", total: "54.00", currency: "PKR", sale_date: todayUtc() },
        user_id: owner.userId,
        published: false,
      },
    ]);
  }, LONG);

  it("gets nothing when the order is rolled back, even after the event was written", async () => {
    const owner = await newCompany();
    await setTarget(owner, 10);
    const attempt = router().forTenant(
      shared(owner.orgId),
      async (query) => {
        await createOrderWithEvents(query, envelopeOf(owner), order("EV-RB"));
        // Both events are there, inside the transaction...
        expect(await query("SELECT name FROM event_outbox WHERE org_id = $1", [owner.orgId])).toHaveLength(2);
        throw new Error("something failed after the order was written");
      },
      { write: true },
    );
    await expect(attempt).rejects.toThrow("something failed");
    // ...and neither the order nor its events after it.
    expect(await outbox(owner)).toEqual([]);
    expect(await ownerRows("SELECT 1 FROM sales WHERE org_id = $1 AND order_ref = 'EV-RB'", [owner.orgId])).toEqual([]);
  }, LONG);

  it("gets sales.threshold_reached once, from the order that reaches the target", async () => {
    const owner = await newCompany();
    await save(owner, order("TH-0")); // 18.00, no target set: no event
    await setTarget(owner, 54);
    await save(owner, order("TH-1")); // 36.00
    await save(owner, order("TH-OLD", 100, "2026-01-15")); // another month
    expect(await reached(owner)).toEqual([]);
    await save(owner, order("TH-2")); // exactly 54.00
    expect((await reached(owner)).map((e) => e.data)).toEqual([{ month: MONTH, total: "54.00", threshold: "54.00", currency: "PKR" }]);
    await save(owner, order("TH-3")); // above it already
    expect(await reached(owner)).toHaveLength(1);
    // A higher target in the same month can be reached too.
    await setTarget(owner, 80);
    await save(owner, order("TH-4")); // 90.00
    expect((await reached(owner)).map((e) => e.data.threshold)).toEqual(["54.00", "80.00"]);
  }, LONG);

  it("gets it exactly once when orders race past the target, with no gap in the stream", async () => {
    const owner = await newCompany();
    await setTarget(owner, 40);
    // Each is 18.00: no one of them reaches 40 alone, and each could miss the
    // others' sales if they didn't wait for each other.
    await Promise.all(["R-1", "R-2", "R-3", "R-4"].map((ref) => save(owner, order(ref))));
    const events = await outbox(owner);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events.filter((e) => e.name === "order.created")).toHaveLength(4);
    expect((await reached(owner)).map((e) => e.data.total)).toEqual(["54.00"]);
  }, LONG);

  it("counts an import's orders towards the target, without an event per order", async () => {
    const owner = await newCompany();
    await setTarget(owner, 30);
    const importId = crypto.randomUUID();
    await router().forTenant(shared(owner.orgId), (query) => createImport(query, owner.orgId, { importId, startedBy: owner.userId, totalRows: 2, totalBatches: 1 }), { write: true });
    const rows = ["IM-1", "IM-2"].map((ref, i) => ({ rowNo: i + 2, cells: [ref, todayUtc(), BILAL, "Desk organizer", "1"] }));
    const { messages, queue } = collector();
    const message = { v: 1, envelope: envelopeOf(owner), importId, batchNo: 1, rows };
    const deps = { authDb: env.AUTH_DB, database: router(), eventQueue: queue };
    expect(await processImportMessage(message, deps)).toMatchObject({ outcome: "processed", imported: 2 });
    expect((await outbox(owner)).map((e) => [e.name, e.data.total])).toEqual([["sales.threshold_reached", "36.00"]]);
    expect(messages).toMatchObject([{ kind: "publish", envelope: { orgId: owner.orgId } }]);
    // The same batch again (queues deliver at least once) adds nothing.
    await processImportMessage(message, deps);
    expect(await outbox(owner)).toHaveLength(1);
  }, LONG);

  it("is published by the hourly sweep when the queue was down, and the order still succeeds", async () => {
    const owner = await newCompany();
    await save(owner, order("SW-1"));
    const broken: EventQueue = { sendBatch: () => Promise.reject(new Error("queue is down")) };
    // What create_order does after its commit: it must not throw.
    await announceEvents(broken, envelopeOf(owner));
    expect((await outbox(owner)).map((e) => e.published)).toEqual([false]);

    const { messages, deps } = publisher();
    await sweepEvents(deps);
    const mine = messages.filter((m) => m.envelope.orgId === owner.orgId);
    expect(mine).toMatchObject([{ kind: "publish", envelope: { userId: "service:event-sweep" } }]);
    if (!mine[0]) throw new Error("no sweep message");
    expect(await publishCompany(mine[0].envelope, deps)).toBe(1);
    expect((await outbox(owner)).map((e) => e.published)).toEqual([true]);
  }, LONG);
});

// ---- The Events methods ----------------------------------------------------------------------

describe("the Events methods", () => {
  let owner: User;
  beforeAll(async () => {
    owner = await newCompany();
  }, LONG);

  it("are advertised where the specification and ChatGPT each look, beside Tasks", async () => {
    const { result } = await send(owner, "server/discover");
    expect(result?.capabilities.extensions).toHaveProperty([EVENTS_EXTENSION]);
    expect(result?.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"]);
    expect(result?.capabilities.events).toEqual({});
  });

  it("events/list describes both events, their payloads and the two delivery modes", async () => {
    const { result } = await send(owner, "events/list");
    expect(result?.resultType).toBe("complete");
    expect(result?.events.map((e: { name: string; delivery: string[] }) => [e.name, e.delivery])).toEqual([
      ["order.created", ["poll", "webhook"]],
      ["sales.threshold_reached", ["poll", "webhook"]],
    ]);
    expect(Object.keys(result?.events[0].payloadSchema.properties)).toEqual(["order_ref", "customer_name", "total", "currency", "sale_date"]);
    expect(result?.events[0].inputSchema).toMatchObject({ type: "object", additionalProperties: false });
  });

  it("events/poll starts from now, then returns each new event once, in pages", async () => {
    await save(owner, order("PL-0"));
    const start = await poll(owner, null);
    expect(start.result).toMatchObject({ resultType: "complete", events: [], truncated: false, hasMore: false, nextPollMs: expect.any(Number) });
    for (const ref of ["PL-1", "PL-2", "PL-3"]) await save(owner, order(ref));

    const first = await poll(owner, start.result?.cursor, { maxEvents: 2 });
    expect(first.result?.events.map((e: { data: { order_ref: string } }) => e.data.order_ref)).toEqual(["PL-1", "PL-2"]);
    expect(first.result?.events[0]).toEqual({ eventId: expect.any(String), name: "order.created", timestamp: expect.stringMatching(/Z$/), data: expect.any(Object) });
    expect(first.result?.hasMore).toBe(true);
    const second = await poll(owner, first.result?.cursor);
    expect(second.result?.events.map((e: { data: { order_ref: string } }) => e.data.order_ref)).toEqual(["PL-3"]);
    expect(second.result?.hasMore).toBe(false);
    expect((await poll(owner, second.result?.cursor)).result?.events).toEqual([]);

    // Asking for the last 0 ms skips the events, and says so.
    expect((await poll(owner, start.result?.cursor, { maxAgeMs: 0 })).result).toMatchObject({ events: [], truncated: true });
  }, LONG);

  it("refuse an unknown event, any argument, a made-up cursor and a header that names another event", async () => {
    expect((await send(owner, "events/poll", { name: "order.deleted", cursor: null })).error).toMatchObject({ code: -32023, data: { kind: "event" } });
    expect((await poll(owner, null, { arguments: { org_id: "demo-cedar-grocers" } })).error).toMatchObject({ code: -32602, message: expect.stringContaining("takes no arguments") });
    for (const cursor of ["nonsense", btoa("{}"), encodeEventCursor({ orgId: owner.orgId, userId: "someone-else" }, 0), encodeEventCursor(owner, 0, "recent")]) {
      expect((await poll(owner, cursor)).error?.code, cursor).toBe(-32602);
    }
    const mismatch = await send(owner, "events/poll", { name: "order.created", cursor: null }, { "Mcp-Name": "sales.threshold_reached" });
    expect(mismatch).toMatchObject({ status: 400, error: { code: -32020 } });
  });

  it("events/subscribe verifies the address first, and is one subscription however often it is sent", async () => {
    const receiver = network.receiver();
    const secret = newSecret();
    const first = await subscribe(owner, receiver.url, secret);
    expect(first.error).toBeUndefined();
    expect(first.result).toMatchObject({ resultType: "complete", id: expect.stringMatching(/^sub_[0-9a-f]{24}$/), cursor: expect.any(String), truncated: false });
    expect(first.result).not.toHaveProperty("deliveryStatus");
    const granted = Date.parse(first.result?.refreshBefore) - Date.now();
    expect(granted).toBeGreaterThan(SUBSCRIPTION_LIMITS.maxTtlMs - 60_000);
    expect(granted).toBeLessThanOrEqual(SUBSCRIPTION_LIMITS.maxTtlMs);
    expect(receiver.posts).toHaveLength(1);
    expect(receiver.posts[0]?.headers["x-mcp-subscription-id"]).toBe(first.result?.id);

    // A refresh: the same ID, no second challenge, and the state of delivery.
    const again = await subscribe(owner, receiver.url, secret, { ttlMs: 1_000 });
    expect(again.result).toMatchObject({ id: first.result?.id, deliveryStatus: { active: true, lastDeliveryAt: null, lastError: null } });
    expect(receiver.posts).toHaveLength(1);
    // One second is too short a life: it gets the shortest we grant.
    expect(Date.parse(again.result?.refreshBefore) - Date.now()).toBeGreaterThan(SUBSCRIPTION_LIMITS.minTtlMs - 60_000);

    const stop = { name: "order.created", arguments: {}, delivery: { url: receiver.url } };
    expect((await send(owner, "events/unsubscribe", stop)).error).toBeUndefined();
    expect((await send(owner, "events/unsubscribe", stop)).error).toBeUndefined();
  }, LONG);

  it("events/subscribe refuses bad addresses, secrets and modes, and stores nothing", async () => {
    const person = await colleague(owner, "member");
    const receiver = network.receiver();
    const code = async (answer: Promise<Answer>) => {
      const { error } = await answer;
      return [error?.code, error?.data?.reason ?? error?.data?.value];
    };
    expect(await code(subscribe(person, "http://hooks.example.com/", newSecret()))).toEqual([-32602, undefined]);
    expect(await code(subscribe(person, "https://10.0.0.1/", newSecret()))).toEqual([-32602, undefined]);
    // This server's own host (BETTER_AUTH_URL in tests).
    expect(await code(subscribe(person, "https://localhost/", newSecret()))).toEqual([-32602, undefined]);
    expect(await code(subscribe(person, receiver.url, "not-a-secret"))).toEqual([-32602, undefined]);
    expect(await code(send(person, "events/subscribe", { name: "order.created", delivery: { mode: "push", url: receiver.url, secret: newSecret() } }))).toEqual([-32026, "push"]);
    expect(await code(subscribe(person, network.receiver(["10.0.0.9"]).url, newSecret()))).toEqual([-32027, "connection_refused"]);
    receiver.echo = false;
    expect(await code(subscribe(person, receiver.url, newSecret()))).toEqual([-32027, "challenge_failed"]);
    await runInDurableObject(env.USER_STATE.getByName(tenantObjectName(person)), (_object, ctx) => {
      expect(ctx.storage.sql.exec("SELECT count(*) AS n FROM event_subscriptions").one()).toEqual({ n: 0 });
      expect(ctx.storage.sql.exec("SELECT count(*) AS n FROM verified_endpoints").one()).toEqual({ n: 0 });
    });
  }, LONG);

  it("events/subscribe stops at the limit per person, and a colleague still has their own", async () => {
    const person = await colleague(owner, "member");
    const mine = subscriptionsOf(person);
    const wanted = (i: number) => ({ id: `sub_${i}`, name: "order.created" as const, url: `https://h${i}.example.com/`, secret: newSecret(), ttlMs: 600_000, startSeq: 0 });
    for (let i = 0; i < SUBSCRIPTION_LIMITS.perUser; i++) expect((await mine.subscribe(wanted(i))).ok).toBe(true);
    const receiver = network.receiver();
    expect((await subscribe(person, receiver.url, newSecret())).error).toMatchObject({ code: -32025, data: { limit: "subscriptions", max: 10 } });
    expect((await subscribe(owner, receiver.url, newSecret())).error).toBeUndefined();
  }, LONG);
});

// ---- Delivery ----------------------------------------------------------------------------------

describe("webhook delivery", () => {
  let owner: User;
  beforeAll(async () => {
    owner = await newCompany();
  }, LONG);

  // Subscribes someone to a new receiver.
  async function subscribed(user: User, name = "order.created") {
    const receiver = network.receiver();
    const secret = newSecret();
    const { result, error } = await subscribe(user, receiver.url, secret, { name });
    expect(error).toBeUndefined();
    return { receiver, secret, id: result?.id as string };
  }
  // Saves an order and publishes it. Returns the messages for this subscription.
  async function publishOrder(user: User, ref: string, subscriptionId: string) {
    await save(user, order(ref));
    const run = publisher();
    await publishCompany(envelopeOf(user), run.deps);
    const messages = run.deliveries().filter((m) => m.subscriptionId === subscriptionId);
    return { ...run, message: messages[0] as Deliver, count: messages.length };
  }

  it("sends one signed event, whose webhook-id is the event's ID", async () => {
    const { receiver, secret, id } = await subscribed(owner);
    const { message, deps, count } = await publishOrder(owner, "DL-1", id);
    expect(count).toBe(1);
    // The message names who and what, never the payload or the secret.
    expect(Object.keys(message).sort()).toEqual(["envelope", "eventId", "kind", "subscriptionId", "v"]);
    expect(await deliverEvent(message, 1, deps)).toBe("delivered");

    const [post] = receiver.events();
    if (!post) throw new Error("nothing arrived");
    expect(post.body).toEqual({
      eventId: message.eventId,
      name: "order.created",
      timestamp: expect.stringMatching(/Z$/),
      data: { order_ref: "DL-1", customer_name: "Bilal Ahmed", total: "18.00", currency: "PKR", sale_date: todayUtc() },
      cursor: expect.any(String),
    });
    expect(post.headers["webhook-id"]).toBe(message.eventId);
    expect(post.headers["x-mcp-subscription-id"]).toBe(id);
    expect(await signedBy(post, secret)).toBe(true);
    for (const hidden of [owner.orgId, owner.userId, owner.email, BILAL]) expect(post.raw).not.toContain(hidden);
    // The cursor in it goes on from here: nothing is missed or repeated.
    await save(owner, order("DL-1B"));
    const next = await poll(owner, post.body.cursor as string);
    expect(next.result?.events.map((e: { data: { order_ref: string } }) => e.data.order_ref)).toEqual(["DL-1B"]);
  }, LONG);

  it("ignores a duplicate: the same message twice, two at once, or the whole event published again", async () => {
    const { receiver, id } = await subscribed(owner);
    const { message, deps } = await publishOrder(owner, "DUP-1", id);
    // Two copies at the same moment: one gets to send, the other is told to wait.
    const both = await Promise.all([deliverEvent(message, 1, deps), deliverEvent(message, 1, deps)]);
    expect(both).toContain("delivered");
    expect(["busy", "duplicate"]).toContain(both.find((o) => o !== "delivered"));
    expect(await deliverEvent(message, 2, deps)).toBe("duplicate");

    // As if the publisher crashed after queuing and before marking it.
    const client = await import("../src/db").then(({ newClient }) => newClient(env.TEST_OWNER_DATABASE_URL, "a crash between the two"));
    await client.connect();
    await client.query("UPDATE event_outbox SET published_at = NULL WHERE org_id = $1", [owner.orgId]);
    await client.end();
    const again = publisher();
    expect(await publishCompany(envelopeOf(owner), again.deps)).toBeGreaterThan(0);
    for (const m of again.deliveries()) await deliverEvent(m, 1, again.deps);
    expect(receiver.events().filter((p) => p.body.eventId === message.eventId)).toHaveLength(1);
  }, LONG);

  it("tries again with the same webhook-id and a new signature, then gives up after the last try", async () => {
    const { receiver, secret, id } = await subscribed(owner);
    const { message, deps } = await publishOrder(owner, "RT-1", id);
    receiver.answer = () => new Response(null, { status: 503 });
    expect(await deliverEvent(message, 1, deps)).toBe("retry");
    receiver.answer = null;
    expect(await deliverEvent(message, 2, deps)).toBe("delivered");
    expect(receiver.events().map((p) => p.headers["webhook-id"])).toEqual([message.eventId, message.eventId]);
    for (const post of receiver.events()) expect(await signedBy(post, secret)).toBe(true);

    const second = await publishOrder(owner, "RT-2", id);
    receiver.answer = () => new Response(null, { status: 500 });
    expect(await deliverEvent(second.message, MAX_SEND_ATTEMPTS, deps)).toBe("abandoned");
    expect(await deliverEvent(second.message, 1, deps)).toBe("duplicate");
    // The client hears about it on its next refresh, as a category only.
    const refresh = await subscribe(owner, receiver.url, secret);
    expect(refresh.result?.deliveryStatus).toMatchObject({ active: true, lastError: "http_5xx", failedSince: expect.any(String) });
    // And the event is still there to read.
    const recent = await callTool(owner, "list_recent_events", { limit: 1 });
    expect(recent.result?.structuredContent.events[0].data.order_ref).toBe("RT-2");
  }, LONG);

  it("hands out no cursor past an event that is still waiting", async () => {
    const { receiver, secret, id } = await subscribed(owner);
    const first = await publishOrder(owner, "CU-1", id);
    const second = await publishOrder(owner, "CU-2", id);
    receiver.answer = () => new Response(null, { status: 500 });
    expect(await deliverEvent(first.message, 1, first.deps)).toBe("retry");
    receiver.answer = null;
    expect(await deliverEvent(second.message, 1, second.deps)).toBe("delivered");
    const refs = async (cursor: string) => (await poll(owner, cursor)).result?.events.map((e: { data: { order_ref: string } }) => e.data.order_ref);
    // Going on from CU-2's cursor, or from a refresh, still gives CU-1.
    expect(await refs(receiver.events().at(-1)?.body.cursor)).toEqual(["CU-1", "CU-2"]);
    expect(await refs((await subscribe(owner, receiver.url, secret)).result?.cursor)).toEqual(["CU-1", "CU-2"]);
    expect(await deliverEvent(first.message, 2, first.deps)).toBe("delivered");
    expect(await refs((await subscribe(owner, receiver.url, secret)).result?.cursor)).toEqual([]);
  }, LONG);

  it("ends the subscription on 410, and never retries a 413", async () => {
    const { receiver, secret, id } = await subscribed(owner);
    const first = await publishOrder(owner, "GO-1", id);
    receiver.answer = () => new Response(null, { status: 413 });
    expect(await deliverEvent(first.message, 1, first.deps)).toBe("abandoned");
    const second = await publishOrder(owner, "GO-2", id);
    receiver.answer = () => new Response(null, { status: 410 });
    expect(await deliverEvent(second.message, 1, second.deps)).toBe("endpoint_gone");
    expect((await publishOrder(owner, "GO-3", id)).count).toBe(0);
    // Subscribing again is a new subscription.
    receiver.answer = null;
    expect((await subscribe(owner, receiver.url, secret)).result).not.toHaveProperty("deliveryStatus");
  }, LONG);

  it("checks where the name points before every send, so moving it inside later doesn't work", async () => {
    const { receiver, id } = await subscribed(owner);
    const { message, deps } = await publishOrder(owner, "RB-1", id);
    network.dns.set(receiver.host, ["169.254.169.254"]);
    expect(await deliverEvent(message, 1, deps)).toBe("retry");
    expect(receiver.events()).toEqual([]);
  }, LONG);

  it("signs with the old and the new secret while a client changes it", async () => {
    const { receiver, secret, id } = await subscribed(owner);
    const next = newSecret();
    await subscribe(owner, receiver.url, next);
    const { message, deps } = await publishOrder(owner, "SE-1", id);
    await deliverEvent(message, 1, deps);
    const [post] = receiver.events();
    if (!post) throw new Error("nothing arrived");
    expect(await signedBy(post, secret)).toBe(true);
    expect(await signedBy(post, next)).toBe(true);
  }, LONG);

  it("sends what was missed when a client comes back with its cursor", async () => {
    const start = (await poll(owner, null)).result?.cursor as string;
    await save(owner, order("MISS-1"));
    await save(owner, order("MISS-2"));
    const receiver = network.receiver();
    const { result } = await subscribe(owner, receiver.url, newSecret(), { cursor: start });
    expect(result).toMatchObject({ truncated: false });
    // Through the real local queue.
    await vi.waitFor(() => expect(receiver.events().map((p) => p.body.data.order_ref).sort()).toEqual(["MISS-1", "MISS-2"]), { timeout: 30_000, interval: 250 });
  }, LONG);

  it("pauses after an hour of failures, and a refresh sends what is waiting", async () => {
    const { receiver, secret, id } = await subscribed(owner);
    const first = await publishOrder(owner, "PA-1", id);
    receiver.answer = () => new Response(null, { status: 500 });
    await deliverEvent(first.message, 1, first.deps);
    // As if that first failure was more than an hour ago.
    await runInDurableObject(env.USER_STATE.getByName(tenantObjectName(owner)), (_object, ctx) => {
      ctx.storage.sql.exec("UPDATE event_subscriptions SET failed_since = failed_since - ? WHERE id = ?", SUBSCRIPTION_LIMITS.suspendAfterMs, id);
    });
    expect(await deliverEvent(first.message, MAX_SEND_ATTEMPTS, first.deps)).toBe("abandoned");
    // Paused: the next event is recorded, but nothing is sent.
    expect((await publishOrder(owner, "PA-2", id)).count).toBe(0);
    receiver.answer = null;
    const refresh = await subscribe(owner, receiver.url, secret);
    expect(refresh.result?.deliveryStatus).toMatchObject({ active: false, lastError: "http_5xx" });
    await vi.waitFor(() => expect(receiver.events().at(-1)?.body.data.order_ref).toBe("PA-2"), { timeout: 30_000, interval: 250 });
  }, LONG);

  it("sends nothing to someone removed after the event was queued, and forgets their subscription", async () => {
    const person = await colleague(owner, "member");
    const { receiver, id } = await subscribed(person);
    const { message, deps } = await publishOrder(owner, "RM-1", id);
    expect(message.envelope).toMatchObject({ orgId: owner.orgId, userId: person.userId });
    await removeInD1(person);
    expect(await deliverEvent(message, 1, deps)).toBe("not_a_member");
    expect(receiver.events()).toEqual([]);
    // The next event doesn't even look at them.
    expect((await publishOrder(owner, "RM-2", id)).count).toBe(0);
    expect(await subscriptionsOf(person).unsubscribe(id)).toBe(false);
  }, LONG);

  it("remove_member ends the person's subscriptions at once", async () => {
    const person = await colleague(owner, "member");
    const { id } = await subscribed(person);
    expect((await callTool(owner, "remove_member", { email: person.email })).result?.isError).toBeFalsy();
    expect(await subscriptionsOf(person).unsubscribe(id)).toBe(false);
  }, LONG);

  it("still reaches someone who was demoted: every member may see orders", async () => {
    const person = await colleague(owner, "admin");
    const { receiver, id } = await subscribed(person);
    const { message, deps } = await publishOrder(owner, "DM-1", id);
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'member\' WHERE "userId" = ?1 AND "organizationId" = ?2').bind(person.userId, person.orgId).run();
    expect(await deliverEvent(message, 1, deps)).toBe("delivered");
    expect(receiver.events()).toHaveLength(1);
  }, LONG);

  it("acks what can't be helped, retries what can, and only logs dead letters", async () => {
    const { receiver, id } = await subscribed(owner);
    const { message, deps } = await publishOrder(owner, "QU-1", id);
    const queued = (body: unknown, attempts = 1) => ({ id: crypto.randomUUID(), body, attempts, ack: vi.fn<() => void>(), retry: vi.fn<(options?: { delaySeconds?: number }) => void>() });
    receiver.answer = () => new Response(null, { status: 500 });
    const [junk, failing] = [queued({ hello: "world" }), queued(message, 2)];
    await consumeEvents([junk, failing], deps);
    expect(junk.ack).toHaveBeenCalledOnce();
    expect(failing.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(failing.ack).not.toHaveBeenCalled();
    const asleep = queued(message);
    await consumeEvents([asleep], { ...deps, database: { forTenant: () => Promise.reject(new Error("Neon is asleep")) } });
    expect(asleep.retry).toHaveBeenCalledOnce();

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const dead = queued(message, 4);
    consumeEventDeadLetters([dead]);
    expect(dead.ack).toHaveBeenCalledOnce();
    expect(JSON.stringify(logged.mock.calls)).toContain("gave_up");
    expect(JSON.stringify(logged.mock.calls)).not.toContain(receiver.host);
  }, LONG);
});

// ---- The tools ------------------------------------------------------------------------------------

describe("the event tools", () => {
  it("set_sales_target is for admins; everyone can see the target and the events", async () => {
    const owner = await newCompany();
    const member = await colleague(owner, "member");
    expect((await callTool(member, "get_sales_target")).result?.structuredContent).toMatchObject({ configured: false, monthly_target: null });
    const refused = await callTool(member, "set_sales_target", { monthly_target: 100 });
    expect(refused.result?.content[0].text).toContain("Forbidden (403)");
    for (const monthly_target of [0, -5, 1.234, 10_000_000_000]) {
      expect((await callTool(owner, "set_sales_target", { monthly_target })).result?.isError, String(monthly_target)).toBe(true);
    }
    const set = await callTool(owner, "set_sales_target", { monthly_target: 100 });
    expect(set.result?.structuredContent).toEqual({ configured: true, month: MONTH, monthly_target: "100.00", month_to_date: "0.00", reached: false });
    expect((await callTool(member, "get_sales_target")).result?.structuredContent).toMatchObject({ configured: true, monthly_target: "100.00" });
    expect((await callTool(member, "list_recent_events")).result?.structuredContent).toEqual({ events: [], nextCursor: null });
  }, LONG);

  it("list_recent_events pages newest first, and its cursor works for no one else", async () => {
    const owner = await newCompany();
    const member = await colleague(owner, "member");
    await setTarget(owner, 30);
    for (const ref of ["LR-1", "LR-2", "LR-3"]) await save(owner, order(ref));
    const names = (a: Answer) => a.result?.structuredContent.events.map((e: { name: string; data: { order_ref?: string } }) => e.data.order_ref ?? e.name);
    const first = await callTool(owner, "list_recent_events", { limit: 2 });
    expect(names(first)).toEqual(["LR-3", "sales.threshold_reached"]);
    const cursor = first.result?.structuredContent.nextCursor as string;
    const second = await callTool(owner, "list_recent_events", { limit: 2, cursor });
    expect(names(second)).toEqual(["LR-2", "LR-1"]);
    expect(second.result?.structuredContent.nextCursor).toBeNull();
    expect(names(await callTool(owner, "list_recent_events", { event: "sales.threshold_reached" }))).toEqual(["sales.threshold_reached"]);
    expect((await callTool(member, "list_recent_events", { cursor })).result?.isError).toBe(true);
    expect((await callTool(owner, "list_recent_events", { cursor: "junk" })).result?.content[0].text).toContain("without cursor");
  }, LONG);
});

// ---- The whole way, through the real queue ------------------------------------------------------------

describe("from an order in the chat to a chart and a report", () => {
  it("create_order reaches the target, both webhooks arrive, and the event's next steps work", async () => {
    const owner = await newCompany();
    const receiver = network.receiver();
    const secret = newSecret();
    for (const name of ["order.created", "sales.threshold_reached"]) expect((await subscribe(owner, receiver.url, secret, { name })).error).toBeUndefined();
    await callTool(owner, "set_sales_target", { monthly_target: 50 });

    const created = await callTool(owner, "create_order", { order_ref: "E2E-1", customer_email: BILAL, lines: [{ product: "Desk organizer", quantity: 3 }] });
    expect(created.result?.isError, created.result?.content[0].text).toBeFalsy();
    await vi.waitFor(() => expect(receiver.events()).toHaveLength(2), { timeout: 45_000, interval: 250 });
    expect(receiver.events().map((p) => p.body.name).sort()).toEqual(["order.created", "sales.threshold_reached"]);
    for (const post of receiver.events()) expect(await signedBy(post, secret)).toBe(true);
    await vi.waitFor(async () => expect((await outbox(owner)).every((e) => e.published)).toBe(true), { timeout: 15_000, interval: 500 });

    // The fallback shows the same event, with what to do about it.
    const arrived = receiver.events().find((p) => p.body.name === "sales.threshold_reached");
    const recent = await callTool(owner, "list_recent_events", { event: "sales.threshold_reached" });
    const [event] = recent.result?.structuredContent.events;
    expect(event.event_id).toBe(arrived?.body.eventId);
    expect(event.data).toEqual({ month: MONTH, total: "54.00", threshold: "50.00", currency: "PKR" });
    const [chart, report] = event.next_steps;
    // The chart: the tool with the sales chart widget, for that month.
    expect(chart.tool).toBe("get_sales_summary");
    const shown = await callTool(owner, chart.tool, chart.arguments);
    expect(shown.result?.structuredContent).toMatchObject({ group_by: "product", totals: { orders: 1, revenue: "54.00" } });
    // The report: the step 14 task for that month. Only started here, without
    // the Tasks extension, so it answers with a report ID.
    expect(report.tool).toBe("generate_sales_report");
    const started = await callTool(owner, report.tool, report.arguments);
    expect(started.result?.structuredContent).toMatchObject({ report_id: expect.any(String), status: "queued" });
    await env.SALES_REPORT.get(started.result?.structuredContent.report_id)
      .then((run) => run.terminate())
      .catch(() => {});
  }, LONG);

  it("submit_draft sends order.created too, once", async () => {
    const owner = await newCompany();
    await callTool(owner, "add_to_draft", { customer_email: BILAL, lines: [{ product: "Desk organizer", quantity: 1 }], order_ref: "DR-1" });
    const submitted = await callTool(owner, "submit_draft");
    expect(submitted.result?.isError, submitted.result?.content[0].text).toBeFalsy();
    expect((await outbox(owner)).map((e) => e.data.order_ref)).toEqual(["DR-1"]);
  }, LONG);
});
