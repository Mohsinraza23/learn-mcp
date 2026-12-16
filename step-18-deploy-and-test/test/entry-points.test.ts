import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import cloudflareConfig from "../cloudflare.config.ts?raw";
import { ENVIRONMENTS, QUEUE_SUFFIXES, queueName } from "../environments";
import type { EventMessage } from "../src/events/messages";
import { SWEEP_IDENTITY } from "../src/events/publisher";
import { DEAD_LETTER_REASON } from "../src/imports/consumer";
import { batchOrders, readOrderCsv } from "../src/imports/csv";
import type { ImportMessage } from "../src/imports/messages";
import { createImport } from "../src/imports/store";
import worker from "../src/index";
import { neonDatabase } from "../src/db";
import { askMcp, BASE, connectNewUser, RESOURCE, worker as fetchWorker } from "./helpers";
import { ownerRows, ownerWrite } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// The Worker's own entry points (step 17): queue(), scheduled() and the edges
// of fetch(). The consumers behind them have their own tests, which call them
// directly. These check the routing in src/index.ts that picks the consumer:
// a renamed queue would break it, and no consumer test would notice.

type User = Awaited<ReturnType<typeof connectNewUser>>;

// The names Cloudflare will really use, from the config that is deployed.
// The config consumes one queue per triggers.queue() entry, named with
// queueName(environment, "<suffix>"); environments.ts gives each environment's
// prefix. These tests run as dev, so they deliver to dev's queue names.
const consumerSuffixes = [...cloudflareConfig.matchAll(/triggers\.queue\(\{\s*name:\s*queueName\(environment, "([^"]+)"\)/g)].map((m) => m[1] ?? "");
const consumerQueues = consumerSuffixes.map((suffix) => `${ENVIRONMENTS.dev.queuePrefix}${suffix}`);
const queueEndingIn = (end: string): string => {
  const name = consumerQueues.find((q) => q.endsWith(end));
  if (!name) throw new Error(`cloudflare.config.ts has no consumer for a queue ending in ${end}`);
  return name;
};

async function deliver(queue: string, bodies: unknown[]) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return getQueueResult(batch, ctx);
}

let user: User;
beforeAll(async () => {
  user = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", user.orgId);
}, 120_000);
afterAll(() => deleteCompanyData(user.orgId), 120_000);

// One import of one good row, recorded the way bulk_import_orders records it.
async function oneImport(orderRef: string): Promise<ImportMessage> {
  const [rows] = batchOrders(readOrderCsv(`order_ref,sale_date,customer_email,product,quantity\n${orderRef},2026-03-01,bilal.ahmed@example.com,Stapler,1`));
  const importId = crypto.randomUUID();
  await neonDatabase(env.HYPERDRIVE.connectionString).forTenant({ orgId: user.orgId }, (query) => createImport(query, user.orgId, { importId, startedBy: user.userId, totalRows: 1, totalBatches: 1 }), {
    write: true,
  });
  return { v: 1, envelope: { orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() }, importId, batchNo: 1, rows: rows ?? [] };
}
const orderExists = async (ref: string) => (await ownerRows("SELECT 1 FROM sales WHERE org_id = $1 AND order_ref = $2", [user.orgId, ref])).length === 1;

describe("queue(): each queue in cloudflare.config.ts reaches its own consumer", () => {
  it("has exactly the four consumers this file checks", () => {
    expect([...consumerSuffixes].sort()).toEqual(["-order-imports", "-order-imports-dlq", "-sales-events", "-sales-events-dlq"]);
  });

  it("gives every environment its own four queues and its own Workflow", () => {
    const names = Object.values(ENVIRONMENTS).flatMap((environment) => QUEUE_SUFFIXES.map((suffix) => queueName(environment, suffix)));
    expect(new Set(names).size).toBe(3 * 4);
    expect(new Set(Object.values(ENVIRONMENTS).map((environment) => environment.workflowName)).size).toBe(3);
  });

  it("order-imports: writes the order", async () => {
    const result = await deliver(queueEndingIn("-order-imports"), [await oneImport("EP-1")]);
    expect(result.explicitAcks).toEqual(["m0"]);
    expect(await orderExists("EP-1")).toBe(true);
  });

  it("order-imports-dlq: writes no order, and marks the rows failed so the import finishes", async () => {
    const message = await oneImport("EP-2");
    const result = await deliver(queueEndingIn("-order-imports-dlq"), [message]);
    expect(result.explicitAcks).toEqual(["m0"]);
    expect(await orderExists("EP-2")).toBe(false);
    expect(await ownerRows("SELECT ok, reason FROM import_rows WHERE org_id = $1 AND import_id = $2", [user.orgId, message.importId])).toEqual([{ ok: false, reason: DEAD_LETTER_REASON }]);
  });

  it("sales-events: publishes the company's waiting events", async () => {
    const waiting = () => ownerRows("SELECT 1 FROM event_outbox WHERE org_id = $1 AND published_at IS NULL", [user.orgId]);
    await ownerInsertEvent(user.orgId);
    expect(await waiting()).toHaveLength(1);
    const message: EventMessage = { v: 1, kind: "publish", envelope: { orgId: user.orgId, userId: user.userId, requestId: "r" } };
    expect((await deliver(queueEndingIn("-sales-events"), [message])).explicitAcks).toEqual(["m0"]);
    expect(await waiting()).toHaveLength(0);
  });

  it("sales-events-dlq: logs the loss, and leaves the event in the outbox for the hourly sweep", async () => {
    await ownerInsertEvent(user.orgId);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const message: EventMessage = { v: 1, kind: "publish", envelope: { orgId: user.orgId, userId: user.userId, requestId: "r-lost" } };
    const result = await deliver(queueEndingIn("-sales-events-dlq"), [message]);
    const lines = error.mock.calls.map(([line]) => line as Record<string, unknown>);
    error.mockRestore();
    expect(result.explicitAcks).toEqual(["m0"]);
    expect(lines).toContainEqual(expect.objectContaining({ event: "event_message", outcome: "gave_up", requestId: "r-lost" }));
    expect(await ownerRows("SELECT 1 FROM event_outbox WHERE org_id = $1 AND published_at IS NULL", [user.orgId])).toHaveLength(1);
  });

  it("a queue it doesn't know: throws, so the messages are retried and not swallowed", async () => {
    await expect(deliver("learn-mcp-something-else", [{}])).rejects.toThrow(/No consumer for the queue/);
  });
});

describe("scheduled(): the hourly sweep", () => {
  it("wakes the publisher for every company, as a service with no membership, and opens no business data", async () => {
    const sent: EventMessage[] = [];
    const ctx = createExecutionContext();
    const queue = { sendBatch: async (messages: Iterable<MessageSendRequest<EventMessage>>) => void sent.push(...[...messages].map((m) => m.body)) };
    // No HYPERDRIVE here: the sweep would throw if it reached for Neon.
    await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), { AUTH_DB: env.AUTH_DB, EVENT_QUEUE: queue } as unknown as Env);
    await waitOnExecutionContext(ctx);
    const companies = (await env.AUTH_DB.prepare('SELECT "id" FROM "organization"').all<{ id: string }>()).results.map((r) => r.id);
    expect(sent.map((m) => m.envelope.orgId).sort()).toEqual(companies.sort());
    expect(companies).toContain(user.orgId);
    for (const message of sent) expect(message).toMatchObject({ kind: "publish", envelope: { userId: SWEEP_IDENTITY } });
  });
});

describe("fetch(): requests that aren't ordinary MCP calls", () => {
  it.each(["GET", "DELETE", "PUT", "POST"])("a %s to /mcp without a token is refused with 401", async (method) => {
    const response = await fetchWorker(new Request(RESOURCE, { method, ...(method === "POST" || method === "PUT" ? { body: "{}" } : {}) }));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  });

  // This server keeps no protocol sessions, so there is no stream to open with
  // GET and no session to end with DELETE.
  it.each(["GET", "DELETE"])("a signed-in %s to /mcp is refused with 405", async (method) => {
    const response = await fetchWorker(new Request(RESOURCE, { method, headers: { Host: "localhost", Authorization: `Bearer ${user.accessToken}`, Accept: "text/event-stream" } }));
    expect(response.status).toBe(405);
  });

  it.each(["{not json", "", "[]", "null", '"text"'])("a body of %j is a client error, never a crash", async (body) => {
    const response = await fetchWorker(
      new Request(RESOURCE, {
        method: "POST",
        headers: { Host: "localhost", Authorization: `Bearer ${user.accessToken}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25" },
        body,
      }),
    );
    // 400, not 403 or 401: the request got past every other check to the parser.
    expect(response.status).toBe(400);
    // And it says nothing about the inside of the server.
    expect(await response.text()).not.toMatch(/\bat \w|\.ts:\d|node_modules/);
  });

  it("an unknown path is 404", async () => {
    expect((await fetchWorker(new Request(`${BASE}/admin`))).status).toBe(404);
  });

  it("answers 503, without details, when the sign-in database can't be read", async () => {
    const prepare = env.AUTH_DB.prepare.bind(env.AUTH_DB);
    // Only the tenant lookup fails, as when D1 drops out after the token check.
    const spy = vi.spyOn(env.AUTH_DB, "prepare").mockImplementation((sql: string) => {
      if (/"tenants"/.test(sql)) throw new Error("D1_ERROR: secret internal detail");
      return prepare(sql);
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await askMcp(user.accessToken, "tools/list");
      expect(spy).toHaveBeenCalled();
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("secret internal detail");
      expect(JSON.stringify(quiet.mock.calls)).not.toContain("secret internal detail");
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
    // And the next request works: nothing about the failure was kept.
    expect((await askMcp(user.accessToken, "tools/list")).status).toBe(200);
  });
});

// One event waiting in the outbox, as create_order leaves it.
async function ownerInsertEvent(orgId: string): Promise<void> {
  await ownerWrite(
    `INSERT INTO event_outbox (org_id, seq, event_key, name, data, user_id, request_id)
     SELECT $1, coalesce(max(seq), 0) + 1, 'ep-' || gen_random_uuid(), 'order.created',
            '{"order_ref": "EP-E", "customer_name": "Bilal Ahmed", "total": "1.00", "currency": null, "sale_date": "2026-03-01"}', 'test', 'test'
       FROM event_outbox WHERE org_id = $1`,
    [orgId],
  );
}
