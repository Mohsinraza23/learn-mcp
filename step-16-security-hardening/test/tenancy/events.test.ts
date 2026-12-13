import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventMessage } from "../../src/events/messages";
import { deliverEvent, publishCompany, type PublisherDeps } from "../../src/events/publisher";
import { createOrderWithEvents, saveSalesTarget } from "../../src/events/store";
import { todayUtc } from "../../src/sales/schema";
import { subscriptionsIn } from "../../src/user-state";
import { fakeNetwork, newSecret, type FakeNetwork, type Receiver } from "../fake-network";
import { mcpRequest } from "../helpers";
import { ownerRows } from "../owner";
import { call, type Company, DIRECTIONS, expectNothingOf, routedTenant, setUpCompanies, tearDownCompanies, workerDatabase } from "./companies";

// Events across companies (step 15): one company never receives, reads or can
// be sent another company's events, whichever tier each is on. Every test has
// a positive control: the company DOES get its own.

type Deliver = Extract<EventMessage, { kind: "deliver" }>;
const LONG = 180_000;

const companies = {} as { a: Company; b: Company };
beforeAll(async () => {
  Object.assign(companies, await setUpCompanies());
}, LONG);
afterAll(async () => {
  await tearDownCompanies(companies.a, companies.b);
}, LONG);

let network: FakeNetwork;
beforeEach(() => {
  network = fakeNetwork();
});
afterEach(() => vi.restoreAllMocks());

const envelope = (company: Company) => ({ orgId: company.orgId, userId: company.user.userId, requestId: crypto.randomUUID() });

function publisher() {
  const messages: EventMessage[] = [];
  const deps: PublisherDeps = {
    authDb: env.AUTH_DB,
    database: workerDatabase(),
    queue: {
      sendBatch: (batch) => {
        for (const { body } of batch) messages.push(body);
        return Promise.resolve();
      },
    },
    subscriptionsOf: subscriptionsIn(env.USER_STATE),
  };
  return { deps, deliveries: () => messages.filter((m): m is Deliver => m.kind === "deliver") };
}

async function rpc(company: Company, method: string, params: Record<string, unknown>) {
  const response = await mcpRequest(company.user.accessToken, method, params);
  return (await response.json()) as { result?: Record<string, any>; error?: { code: number; message: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- varies by method
}

async function subscribe(company: Company, name: string): Promise<{ receiver: Receiver; id: string }> {
  const receiver = network.receiver();
  const { result, error } = await rpc(company, "events/subscribe", { name, delivery: { mode: "webhook", url: receiver.url, secret: newSecret() }, cursor: null });
  expect(error).toBeUndefined();
  return { receiver, id: result?.id };
}

// An order that also reaches the company's monthly target: one event of each kind.
async function orderReachingTarget(company: Company): Promise<string> {
  const ref = `XE-${crypto.randomUUID().slice(0, 8)}`;
  await workerDatabase().forTenant(
    routedTenant(company),
    async (query) => {
      const [month] = await query<{ total: string }>(
        `SELECT coalesce(sum(l.quantity * l.unit_price), 0)::text AS total FROM sales AS s JOIN sale_lines AS l ON l.org_id = s.org_id AND l.sale_id = s.sale_id
         WHERE s.org_id = $1 AND s.sale_date >= date_trunc('month', $2::date)`,
        [company.orgId, todayUtc()],
      );
      await saveSalesTarget(query, envelope(company), Number(month?.total) + 0.01);
      await createOrderWithEvents(query, envelope(company), {
        orderRef: ref,
        saleDate: todayUtc(),
        customerEmail: company.customerEmail,
        lines: [{ product: company.product, quantity: 1 }],
      });
    },
    { write: true },
  );
  return ref;
}

describe.each(DIRECTIONS)("%s", (_name, selfKey, otherKey) => {
  const self = () => companies[selfKey];
  const other = () => companies[otherKey];

  it("a subscriber gets their own company's events and never the other's", async () => {
    // Publish what earlier tests left in both outboxes, so the counts below are
    // about this test's events only. Nobody here is subscribed to those.
    for (const company of [self(), other()]) await publishCompany(envelope(company), publisher().deps);
    const mine = { order: await subscribe(self(), "order.created"), target: await subscribe(self(), "sales.threshold_reached") };
    const theirs = await subscribe(other(), "order.created");

    // The OTHER company sells something: everything it causes is delivered.
    const theirRef = await orderReachingTarget(other());
    const run = publisher();
    expect(await publishCompany(envelope(other()), run.deps)).toBe(2);
    for (const message of run.deliveries()) {
      expect(message.envelope.orgId).toBe(other().orgId);
      await deliverEvent(message, 1, run.deps);
    }
    expect(theirs.receiver.events().map((p) => p.body.data.order_ref)).toEqual([theirRef]);
    expect(mine.order.receiver.events()).toEqual([]);
    expect(mine.target.receiver.events()).toEqual([]);

    // Positive control: our own arrives.
    const ref = await orderReachingTarget(self());
    const own = publisher();
    await publishCompany(envelope(self()), own.deps);
    for (const message of own.deliveries()) await deliverEvent(message, 1, own.deps);
    expect(mine.order.receiver.events().map((p) => p.body.data.order_ref)).toEqual([ref]);
    expect(mine.target.receiver.events()).toHaveLength(1);
    expect(theirs.receiver.events()).toHaveLength(1);
    expectNothingOf(other(), [...mine.order.receiver.posts, ...mine.target.receiver.posts], "a webhook");
  }, LONG);

  it("a forged queue message can't carry the other company's event to our webhook, or ours to theirs", async () => {
    const { receiver, id } = await subscribe(self(), "order.created");
    const theirs = await subscribe(other(), "order.created");
    await orderReachingTarget(other());
    const run = publisher();
    await publishCompany(envelope(other()), run.deps);
    const real = run.deliveries().find((m) => m.subscriptionId === theirs.id);
    if (!real) throw new Error("the other company's own delivery is missing");

    const forged: [string, Deliver][] = [
      ["our envelope and subscription, their event", { ...real, envelope: envelope(self()), subscriptionId: id }],
      ["our envelope, their subscription and event", { ...real, envelope: envelope(self()) }],
      ["their company, our user", { ...real, envelope: { ...envelope(self()), orgId: other().orgId }, subscriptionId: id }],
      ["our company, their user", { ...real, envelope: { ...envelope(other()), orgId: self().orgId } }],
    ];
    for (const [what, message] of forged) expect(["gone", "not_a_member"], what).toContain(await deliverEvent(message, 1, run.deps));
    expect(receiver.events()).toEqual([]);
    expect(theirs.receiver.events()).toEqual([]);

    // Even if our subscription had somehow been told to expect their event, the
    // event is read under our company's row-level security, where it isn't.
    const [{ seq } = { seq: 0 }] = await ownerRows<{ seq: number }>("SELECT seq::int AS seq FROM event_outbox WHERE org_id = $1 AND event_id = $2", [other().orgId, real.eventId], other().ownerUrl);
    const planted = await run.deps.subscriptionsOf(envelope(self())).enqueue([{ seq: seq + 1_000, eventId: real.eventId, name: "order.created" }]);
    expect(planted.some((p) => p.subscriptionId === id)).toBe(true);
    expect(await deliverEvent({ ...real, envelope: envelope(self()), subscriptionId: id }, 1, run.deps)).toBe("gone");
    expect(receiver.events()).toEqual([]);
    // Positive control: the real message works.
    expect(await deliverEvent(real, 1, run.deps)).toBe("delivered");
    await run.deps.subscriptionsOf(envelope(self())).clear();
  }, LONG);

  it("polling and list_recent_events show only our own events, and the other company's cursor is refused", async () => {
    const start = async (company: Company) => (await rpc(company, "events/poll", { name: "order.created", cursor: null })).result?.cursor as string;
    const [mine, theirs] = [await start(self()), await start(other())];
    const theirRef = await orderReachingTarget(other());
    const ref = await orderReachingTarget(self());

    const polled = await rpc(self(), "events/poll", { name: "order.created", cursor: mine });
    expect(polled.result?.events.map((e: { data: { order_ref: string } }) => e.data.order_ref)).toEqual([ref]);
    expect((await rpc(self(), "events/poll", { name: "order.created", cursor: theirs })).error?.code).toBe(-32602);

    const recent = await call(self().user.accessToken, "list_recent_events", { limit: 50 });
    const text = JSON.stringify(recent);
    expect(text).toContain(ref);
    expect(text).not.toContain(theirRef);
    expectNothingOf(other(), recent, "list_recent_events");
    const theirPage = await call(other().user.accessToken, "list_recent_events", { limit: 1 });
    expect((await call(self().user.accessToken, "list_recent_events", { cursor: theirPage.structuredContent?.nextCursor })).isError).toBe(true);
  }, LONG);

  it("our target is ours: setting it changes nothing for the other company", async () => {
    const before = (await call(other().user.accessToken, "get_sales_target")).structuredContent;
    expect((await call(self().user.accessToken, "set_sales_target", { monthly_target: 123.45 })).structuredContent).toMatchObject({ monthly_target: "123.45" });
    expect((await call(other().user.accessToken, "get_sales_target")).structuredContent).toEqual(before);
    expect(before?.monthly_target).not.toBe("123.45");
  }, LONG);

  it("the same person, address and event in two companies are two subscriptions", async () => {
    const receiver = network.receiver();
    const ids = [];
    for (const company of [self(), other()]) {
      const { result } = await rpc(company, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: receiver.url, secret: newSecret() } });
      ids.push(result?.id);
    }
    expect(new Set(ids).size).toBe(2);
    // Stopping ours leaves theirs.
    await rpc(self(), "events/unsubscribe", { name: "order.created", delivery: { url: receiver.url } });
    expect(await subscriptionsIn(env.USER_STATE)(envelope(self())).unsubscribe(ids[0])).toBe(false);
    expect(await subscriptionsIn(env.USER_STATE)(envelope(other())).unsubscribe(ids[1])).toBe(true);
  }, LONG);
});
