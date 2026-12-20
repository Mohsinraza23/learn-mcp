import { AsyncLocalStorage } from "node:async_hooks";
import { env, tracing } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { neonDatabase } from "../src/db";
import type { EventMessage } from "../src/events/messages";
import worker from "../src/index";
import { workflowRuns } from "../src/reports/runs";
import { setTracer, traced, type SpanAttributes, type Tracer } from "../src/trace";
import { askMcp, connectNewUser, mcpRequest } from "./helpers";
import { copyCompanyData, deleteCompanyData } from "./seed";

// What we could see if something broke (step 17): one log line for every tool
// call, spans around the slow parts, and nothing private in either.

interface Seen {
  name: string;
  parent: string | null;
  attributes: SpanAttributes;
  error: boolean;
}

// A tracer that remembers, in place of Cloudflare's, whose spans a test can't
// read back. Like the real one it nests by async context, because the audit row
// is written in the background while the next call is already running.
let spans: Seen[] = [];
const inside = new AsyncLocalStorage<string>();
const recorder: Tracer = {
  enterSpan(name, work) {
    const seen: Seen = { name, parent: inside.getStore() ?? null, attributes: {}, error: false };
    spans.push(seen);
    return inside.run(name, () => work({ setAttributes: (a) => Object.assign(seen.attributes, a), setStatus: () => (seen.error = true) }));
  },
};

let lines: unknown[][] = [];
let sent: EventMessage[] = [];
beforeEach(() => {
  spans = [];
  sent = [];
  // Held back, so an order saved in one test doesn't have its queue message
  // handled in the middle of the next, adding spans and lines of its own.
  vi.spyOn(env.EVENT_QUEUE, "sendBatch").mockImplementation(async (messages) => {
    sent.push(...[...messages].map((m) => m.body as EventMessage));
    return undefined as never;
  });
  lines = [];
  setTracer(recorder);
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args));
});
afterEach(() => {
  setTracer(tracing);
  vi.restoreAllMocks();
});
const logged = (event: string) => lines.map(([line]) => line as Record<string, unknown>).filter((line) => line?.event === event);
const named = (name: string) => spans.filter((span) => span.name === name);

let user: Awaited<ReturnType<typeof connectNewUser>>;
beforeAll(async () => {
  user = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", user.orgId);
}, 120_000);
afterAll(() => deleteCompanyData(user.orgId), 120_000);

const callTool = (name: string, args: Record<string, unknown>) => mcpRequest(user.accessToken, "tools/call", { name, arguments: args });

describe("one log line per tool call", () => {
  it("says who, which tool, how it went and how long it took", async () => {
    await (await callTool("list_orders", { customer: "aisha" })).text();
    const [line, ...more] = logged("tool_call");
    expect(more).toEqual([]);
    expect(line).toEqual({ event: "tool_call", requestId: expect.any(String), orgId: user.orgId, userId: user.userId, tool: "list_orders", outcome: "ok", durationMs: expect.any(Number) });
  });

  it.each([
    ["input the schema refuses", "list_orders", { limit: "private-value-77" }, "list_orders"],
    ["a tool that doesn't exist", "private-value-77", {}, "unknown_tool"],
  ])("covers a call that never reached its tool: %s", async (_, name, args, tool) => {
    await (await callTool(name, args)).text();
    await vi.waitFor(() => expect(logged("tool_call")).toHaveLength(1));
    expect(logged("tool_call")[0]).toMatchObject({ tool, outcome: "rejected", error: { kind: "invalid_request" }, userId: user.userId });
    expect(JSON.stringify(lines)).not.toContain("private-value-77");
  });

  it("never holds the input, the result, the token or an email address", async () => {
    await (await callTool("create_order", { order_ref: "OBS-1", customer_email: "aisha.khan@example.com", lines: [{ product: "Stapler", quantity: 2 }] })).text();
    await (await callTool("list_orders", { customer: "aisha.khan@example.com" })).text();
    // By the time the two lines are there, so are the spans.
    expect(logged("tool_call").length).toBeGreaterThanOrEqual(2);
    const everything = JSON.stringify([lines, spans]);
    for (const secret of ["aisha", "Stapler", "OBS-1", user.accessToken, "SELECT", "@"]) expect(everything, secret).not.toContain(secret);
  });
});

describe("spans", () => {
  it("a tool call holds its transaction, which holds its connection", async () => {
    await (await callTool("list_orders", {})).text();
    expect(named("tool.call")[0]).toMatchObject({ parent: null, attributes: { "app.tool": "list_orders", "app.outcome": "ok", "app.org_id": user.orgId, "app.user_id": user.userId } });
    expect(named("db.transaction")[0]).toMatchObject({ parent: "tool.call", attributes: { "db.system.name": "postgresql", "app.org_id": user.orgId, "app.write": false } });
    expect(named("db.transaction")[0]?.attributes["app.queries"]).toBeGreaterThan(0);
    expect(named("db.connect")[0]?.parent).toBe("db.transaction");
  });

  it("the request ID is on the tool call's span, its log line, its queue message and the consumer's span and line", async () => {
    await (await callTool("create_order", { order_ref: "OBS-2", customer_email: "aisha.khan@example.com", lines: [{ product: "Stapler", quantity: 1 }] })).text();
    const requestId = named("tool.call").find((span) => span.attributes["app.outcome"] === "ok")?.attributes["app.request_id"];
    expect(requestId).toEqual(expect.any(String));
    expect(logged("tool_call").map((line) => line.requestId)).toContain(requestId);
    expect(named("queue.send")[0]).toMatchObject({ parent: "tool.call", attributes: { "messaging.destination.name": "sales-events", "messaging.batch.message_count": 1 } });
    expect(sent.map((message) => message.envelope.requestId)).toEqual([requestId]);

    const batch = createMessageBatch("any-sales-events", [{ id: "m0", timestamp: new Date(), attempts: 1, body: sent[0] }]);
    await worker.queue(batch, env);
    expect((await getQueueResult(batch, createExecutionContext())).explicitAcks).toEqual(["m0"]);
    expect(named("queue.message")[0]?.attributes).toMatchObject({ "app.request_id": requestId, "app.outcome": "published", "app.kind": "publish" });
    expect(logged("event_message")[0]).toMatchObject({ requestId, outcome: "published" });
  });

  it("calls to the Workflow engine have one each", async () => {
    const fake = { create: async () => ({}) } as unknown as typeof env.SALES_REPORT;
    await workflowRuns(fake).start("r-1", {} as never);
    expect(named("workflow.start")[0]?.attributes).toEqual({ "app.report_id": "r-1" });
  });

  it("a Postgres error shows its code, and not the row it quotes", async () => {
    const failing = neonDatabase(env.HYPERDRIVE.connectionString).forTenant({ orgId: user.orgId }, (query) => query("SELECT 'private-row-value'::int"));
    await expect(failing).rejects.toThrow(/private-row-value/); // the caller still gets the real error
    expect(named("db.transaction")[0]).toMatchObject({ error: true, attributes: { "error.type": "22P02" } });
    expect(JSON.stringify(spans)).not.toContain("private-row-value");
  });

  it("traced() changes nothing about the work, with Cloudflare's tracer, with ours or with none", async () => {
    class Odd extends Error {}
    for (const tracer of [tracing, recorder, null]) {
      setTracer(tracer);
      await expect(traced("t", { a: 1 }, async () => 42)).resolves.toBe(42);
      const error = new Odd("same object");
      await expect(traced("t", {}, () => Promise.reject(error))).rejects.toBe(error);
    }
  });
});
