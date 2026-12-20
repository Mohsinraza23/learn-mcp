// `bindings` is the same env object that fetch() receives below. Importing it
// lets the handler and Better Auth, which are built once at module level,
// reach AUTH_DB, HYPERDRIVE and the other bindings. The secrets are read in
// src/env.ts only.
import { env as bindings, tracing, waitUntil } from "cloudflare:workers";
import { DEFAULT_MAX_REQUEST_BODY_SIZE } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { type Auth, createAuth } from "./auth/config";
import { authPage } from "./auth/pages";
import { callRecorder } from "./audit";
import { billingGate } from "./billing/gate";
import { PLANS_PATH, plansRoute } from "./billing/page";
import { stripeApi } from "./billing/stripe";
import { usageOf } from "./billing/usage";
import { stripeWebhook, WEBHOOK_PATH } from "./billing/webhook";
import { confirmer, linkOpener } from "./confirm";
import { describeError, neonDatabase } from "./db";
import { betterAuthSecret, confirmationKey, stripeSecretKey, stripeWebhookSecret } from "./env";
import { logToolCall } from "./errors";
import { tooManyRequestsResponse } from "./rate-limit";
import { insufficientScopeResponse, isToolName, missingMethodScopes, STOCKROOM_SCOPES } from "./scopes";
import { betterAuthDirectory } from "./company";
import { d1ListMembers } from "./members";
import { embedderFor } from "./embeddings";
import { createServer } from "./server";
import { playbookStore } from "./playbook";
import { settingsStore } from "./settings";
import { callFromAuthInfo, forbiddenResponse, resolveTenant, tenantFromAuthInfo, tenantObjectName, toAuthInfo, unavailableResponse, type TenantContext } from "./tenant";
import { dedicatedDatabasesFrom, tenantRouter } from "./tenant-router";
import { setTracer } from "./trace";
import { subscriptionsIn, userStateFor } from "./user-state";
import { consumeEventDeadLetters, consumeEvents, sweepEvents } from "./events/publisher";
import { eventHeaderProblem } from "./events/protocol";
import { consumeDeadLetters, consumeImportBatch } from "./imports/consumer";
import { workflowRuns } from "./reports/runs";

// The Durable Object class must be exported from the Worker's main module, so
// the USER_STATE binding in cloudflare.config.ts can find it.
export { UserState } from "./user-state";
// The company's usage counts (step 20), for the COMPANY_USAGE binding.
export { CompanyUsage } from "./billing/usage";
// The same for the Workflow class (step 13): the SALES_REPORT binding's
// exportName in cloudflare.config.ts names it.
export { SalesReportWorkflow } from "./reports/workflow";

// The runtime's tracer, for the custom spans (step 17, src/trace.ts). Every
// entry point of this Worker loads this file, the Workflow and the Durable
// Object included, so they all get it.
setTracer(tracing);

// This server's /mcp URL and Better Auth's issuer, both from BETTER_AUTH_URL.
// Tokens must name the first as their audience and the second as their issuer.
const MCP_RESOURCE = `${bindings.BETTER_AUTH_URL}/mcp`;
const ISSUER = `${bindings.BETTER_AUTH_URL}/api/auth`;

// CORS, for MCP clients that run in a web page rather than on a server (Claude
// and ChatGPT connect from their servers, so CORS doesn't affect them). Any
// origin may call /mcp and read the discovery documents, which is safe because
// /mcp is authorised by the bearer token, never by a cookie, and the documents
// are public. Credentials are never allowed, so a page can't borrow a signed-in
// user's cookies through these routes. The cookie-based /api/auth routes
// (sign-in, consent, session) get no CORS headers at all: only our own pages
// may call them.
//
// The browser must be able to read WWW-Authenticate on a 401: it is how a
// client finds the discovery document and starts signing the user in.
const EXPOSED_HEADERS = "WWW-Authenticate, mcp-session-id";
function withPublicCors(response: Response): Response {
  const result = new Response(response.body, response);
  result.headers.set("Access-Control-Allow-Origin", "*");
  result.headers.set("Access-Control-Expose-Headers", EXPOSED_HEADERS);
  return result;
}

// Better Auth: the OAuth server, sign-in and companies, stored in D1. Built
// once per Worker instance, on its first request rather than at startup:
// creating it writes the /mcp resource to D1, and a Worker may not do I/O
// while it is loading. It keeps no request data between requests.
let auth: Auth | undefined;
function getAuth(): Auth {
  auth ??= createAuth({
    database: bindings.AUTH_DB,
    secret: betterAuthSecret(),
    baseURL: bindings.BETTER_AUTH_URL,
  });
  return auth;
}

// Created once, when the Worker starts. We pass a factory, not a server, so the
// handler can build a new McpServer for every request. The factory hands each
// server the request's tenant context, which serveMcp() below resolved once
// after checking the token, so every handler gets the company, user, role,
// tier and request ID from there only. It also hands over the tenant router
// (src/tenant-router.ts), the tools' only way to Neon: it sends a shared-tier
// company to the shared database (HYPERDRIVE) and an enterprise company to its
// own (a TENANT_DB_* binding). A Hyperdrive connectionString is a short-lived
// address of Hyperdrive's pool (not of Neon itself), so it is read for each
// request. neonDatabase() only remembers it, and each transaction opens and
// closes its own cheap connection to the pool, so nothing about the database
// is kept between requests. Hyperdrive signs in to Neon as stockroom_app, the
// least-privilege role, for every tenant database.
//
// The company tools also get the settings store (the same router, plus the
// SETTINGS KV cache) and the company directory, which writes memberships and
// invitations through Better Auth's database adapter.
const routedDatabase = () => tenantRouter(neonDatabase(bindings.HYPERDRIVE.connectionString), dedicatedDatabasesFrom(bindings));

// Where an owner or admin changes the plan. null in a ChatGPT listing
// (environments.ts, listing): the limits stay, every mention of plans and
// payment goes.
const PLANS_URL = bindings.LISTING === "chatgpt" ? null : `${bindings.BETTER_AUTH_URL}${PLANS_PATH}`;

const handler = createMcpHandler(
  ({ authInfo }) => {
    const database = routedDatabase();
    const tenant = tenantFromAuthInfo(authInfo);
    const call = callFromAuthInfo(authInfo);
    const userState = userStateFor(bindings.USER_STATE, tenant);
    return createServer({
      tenant,
      call,
      // Step 16: asks the person before anything that can't be undone.
      confirm: confirmer({ tenant, userState, call, key: confirmationKey() }),
      openLink: linkOpener({ tenant, key: confirmationKey() }),
      payments: PLANS_URL === null ? null : { stripe: stripeApi(stripeSecretKey()), plansUrl: PLANS_URL },
      searchAllowed: async () => (await bindings.SEARCH_LIMITER.limit({ key: tenantObjectName(tenant) })).success,
      listMembers: d1ListMembers(bindings.AUTH_DB),
      database,
      settings: settingsStore(database, bindings.SETTINGS),
      playbooks: playbookStore(database, bindings.SETTINGS),
      directory: betterAuthDirectory(getAuth, bindings.AUTH_DB, bindings.BETTER_AUTH_URL),
      embedder: embedderFor(bindings),
      // The user's own Durable Object, named from the verified company and
      // user only (step 11). Holds application state, not an MCP session.
      userState,
      // The order-imports queue (step 12), as producer.
      importQueue: bindings.IMPORT_QUEUE,
      // The generate_sales_report Workflow (step 13).
      reportRuns: workflowRuns(bindings.SALES_REPORT),
      // Events (step 15): the queue that wakes the publisher, and people's
      // webhook subscriptions in their own Durable Objects.
      events: { queue: bindings.EVENT_QUEUE, subscriptionsOf: subscriptionsIn(bindings.USER_STATE), ownHost: new URL(bindings.BETTER_AUTH_URL).hostname },
    });
  },
  { route: "/mcp", corsOptions: { exposeHeaders: EXPOSED_HEADERS } },
);

// Runs for a request whose token requireMcpAuth has already verified
// (signature, issuer, audience /mcp, expiry). We resolve the tenant context
// once, here: the company from the token, then membership, the current role
// and the company's tier from D1, in one query. No Neon connection is opened
// here; only a tool that needs business data opens one, through the router.
// Then we pass the request to the MCP handler with the context attached.
async function serveMcp(request: Request, claims: Record<string, unknown>): Promise<Response> {
  const started = Date.now();
  let result;
  try {
    result = await resolveTenant(claims, bindings.AUTH_DB);
  } catch (error) {
    // The kind of error only: never its text, which could quote data.
    console.error("Resolving the tenant failed", describeError(error));
    return unavailableResponse();
  }
  if (!result.ok) return forbiddenResponse(result.reason);
  const { tenant } = result;

  // What the request asks for, read once, so the checks below can come before
  // the MCP handler. Anything that isn't JSON goes on as it is: the handler
  // parses the same text and refuses it.
  const body = await peek(request);
  if (body === "too large") return new Response(null, { status: 413 });

  // One person's requests per minute, counted before any database is opened.
  const allowed = await bindings.MCP_LIMITER.limit({ key: tenantObjectName(tenant) });
  if (!allowed.success) {
    console.warn({ event: "rate_limited", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId });
    return tooManyRequestsResponse(body.id);
  }

  const mismatch = await eventHeaderProblem(request);
  if (mismatch) return mismatch;

  // The plan check every tool call goes through (src/errors.ts).
  const billing = billingGate({ tenant, database: routedDatabase(), usage: usageOf(bindings.COMPANY_USAGE, tenant), plansUrl: PLANS_URL });
  const authInfo = toAuthInfo(claims, tenant, MCP_RESOURCE, callRecorder(tenant, routedDatabase(), waitUntil, billing));
  // The scopes of the methods requireScopes can't guard (src/scopes.ts).
  const missing = missingMethodScopes(body.methods, authInfo.scopes);
  if (missing.length > 0) {
    logScopeRefusal(tenant, body.methods.join(","));
    return insufficientScopeResponse(missing, MCP_RESOURCE);
  }

  const response = await handler.fetch(request, { authInfo });
  if (body.tool !== null) {
    if (response.status === 403) logScopeRefusal(tenant, body.tool);
    waitUntil(recordRejected(response.clone(), body.tool, authInfo, started));
  }
  return response;
}

interface Peek {
  id: string | number | null;
  methods: string[];
  // The tool a tools/call names, or null for any other request.
  tool: string | null;
}

async function peek(request: Request): Promise<Peek | "too large"> {
  const nothing: Peek = { id: null, methods: [], tool: null };
  if (request.method !== "POST") return nothing;
  const text = await request.clone().text();
  // The MCP handler's own limit, applied here so it also covers this read.
  if (text.length > DEFAULT_MAX_REQUEST_BODY_SIZE) return "too large";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return nothing;
  }
  // The older protocol allows several messages in one body: look at them all.
  const messages = (Array.isArray(parsed) ? parsed : [parsed]).filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null);
  const methods = messages.map((m) => m.method).filter((m) => typeof m === "string");
  const toolCall = messages.find((m) => m.method === "tools/call");
  const name = (toolCall?.params as { name?: unknown } | undefined)?.name;
  const id = messages[0]?.id;
  return { id: typeof id === "string" || typeof id === "number" ? id : null, methods, tool: toolCall ? (isToolName(name) ? name : "unknown_tool") : null };
}

function logScopeRefusal(tenant: TenantContext, what: string): void {
  console.warn({ event: "scope_refused", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, what: what.slice(0, 200) });
}

// A tool call that never reached its tool (no scope, or input that fails the
// schema) has no log line and no audit row yet. Checked once the answer is complete, when it is
// certain whether the tool was reached. A client that hangs up without reading
// the answer would leave this waiting for ever, so it waits ten seconds at most.
async function recordRejected(response: Response, tool: string, authInfo: ReturnType<typeof toAuthInfo>, started: number): Promise<void> {
  const durationMs = Date.now() - started;
  await Promise.race([response.text().catch(() => ""), scheduler.wait(10_000)]);
  const call = callFromAuthInfo(authInfo);
  if (call.reached) return;
  const kind = response.status === 403 ? "missing_scope" : "invalid_request";
  // The tool's name only if it is one of ours (see peek): a made-up name is
  // text from outside. What was wrong with the input is not logged either.
  logToolCall({ event: "tool_call", requestId: call.requestId, orgId: call.orgId, userId: call.userId, tool, outcome: "rejected", durationMs, error: { kind } });
  call.note(kind);
  call.record(tool, "rejected");
}

// The token check in front of /mcp, built with Better Auth on first use. A
// request without a valid token gets a 401 whose WWW-Authenticate header
// points to /.well-known/oauth-protected-resource, which is how Claude and
// ChatGPT find out where to sign the user in. It also names the scopes to ask
// for; the user can still untick any of them on the consent page.
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function getProtectedMcp() {
  protectedMcp ??= requireMcpAuth(getAuth(), serveMcp, { resource: MCP_RESOURCE, issuer: ISSUER, challengeScopes: [...STOCKROOM_SCOPES] });
  return protectedMcp;
}

// Export an object, because Wrangler treats a default-exported function as a
// WorkerEntrypoint class.
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // The discovery documents clients fetch after a 401:
    // /.well-known/oauth-protected-resource and
    // /.well-known/oauth-authorization-server. Public, so any origin may read them.
    if (pathname.startsWith("/.well-known/")) {
      return withPublicCors(await getAuth().handler(request));
    }

    // Better Auth's API: sign-in, OAuth authorize and token, client
    // registration and JWKS. Same-origin only (no CORS headers).
    if (pathname.startsWith("/api/auth/")) {
      return getAuth().handler(request);
    }

    // Stripe's events (step 20). No sign-in: each is checked by its signature.
    if (pathname === WEBHOOK_PATH) {
      return stripeWebhook(request, { authDb: env.AUTH_DB, database: routedDatabase(), secret: stripeWebhookSecret() });
    }

    // The plans page, where an owner or admin goes to Stripe to pay (step 20).
    if (pathname === PLANS_PATH || pathname.startsWith(`${PLANS_PATH}/`)) {
      const answer = await plansRoute(request, {
        origin: bindings.BETTER_AUTH_URL,
        authDb: env.AUTH_DB,
        database: routedDatabase(),
        stripe: stripeApi(stripeSecretKey()),
        session: async (headers) => {
          const found = await getAuth().api.getSession({ headers });
          if (!found) return null;
          const active = (found.session as Record<string, unknown>).activeOrganizationId;
          return { userId: found.user.id, orgId: typeof active === "string" && active !== "" ? active : null };
        },
        allowed: async (who) => (await bindings.MCP_LIMITER.limit({ key: tenantObjectName(who) })).success,
      });
      if (answer) return answer;
    }

    // The sign-in, choose-a-company and consent pages.
    const page = authPage(request);
    if (page) return page;

    // Every MCP request needs a valid token. The one exception is a browser's
    // CORS preflight (OPTIONS), which never carries a token and gets only
    // CORS headers back, no data.
    // The token check answers a 401 or our 403 itself, without the MCP
    // handler's CORS headers, so they are added here.
    if (pathname === "/mcp" && request.method !== "OPTIONS") {
      return withPublicCors(await getProtectedMcp()(request));
    }

    // Preflights, and anything else (which the handler answers with 404).
    return handler(request, env, ctx);
  },

  // The queue consumer, in the same Worker that serves /mcp. Cloudflare calls
  // it with a batch of messages from ONE queue: the order imports (step 12),
  // the sales events (step 15), or the dead-letter queue of either. Each message
  // carries its own tenant envelope, which src/imports/consumer.ts and
  // src/events/publisher.ts check against D1 before doing anything.
  // The database is the same tenant router the tools use, built for this
  // batch (a Hyperdrive connectionString is short-lived).
  async queue(batch, env) {
    const deps = {
      authDb: env.AUTH_DB,
      database: tenantRouter(neonDatabase(env.HYPERDRIVE.connectionString), dedicatedDatabasesFrom(env)),
    };
    // Matched by the end of the name, so the next step's copy, whose names
    // carry its own number, works unchanged. An unknown queue throws: its
    // messages are then retried, not swallowed by the wrong consumer.
    if (batch.queue.endsWith("-sales-events")) {
      await consumeEvents(batch.messages, { ...deps, queue: env.EVENT_QUEUE, subscriptionsOf: subscriptionsIn(env.USER_STATE) });
    } else if (batch.queue.endsWith("-sales-events-dlq")) consumeEventDeadLetters(batch.messages);
    else if (batch.queue.endsWith("-order-imports")) await consumeImportBatch(batch.messages, { ...deps, eventQueue: env.EVENT_QUEUE });
    else if (batch.queue.endsWith("-order-imports-dlq")) await consumeDeadLetters(batch.messages, deps);
    else throw new Error(`No consumer for the queue ${batch.queue}.`);
  },

  // The cron trigger (step 15), once an hour: publishes any event whose queue
  // message was lost. Almost always there is nothing to do.
  async scheduled(_controller, env) {
    await sweepEvents({ authDb: env.AUTH_DB, queue: env.EVENT_QUEUE });
  },
} satisfies ExportedHandler<Env>;
