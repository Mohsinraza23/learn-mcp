// `bindings` is the same env object that fetch() receives below. Importing it
// lets the handler and Better Auth, which are built once at module level,
// reach NOTES, AUTH_DB and the auth settings.
import { env as bindings } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { type Auth, createAuth } from "./auth/config";
import { authPage } from "./auth/pages";
import { forbiddenResponse, identityFromAuthInfo, resolveIdentity, toAuthInfo } from "./identity";
import { d1ListMembers } from "./members";
import { createServer } from "./server";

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
    secret: bindings.BETTER_AUTH_SECRET,
    baseURL: bindings.BETTER_AUTH_URL,
  });
  return auth;
}

// Created once, when the Worker starts. We pass a factory, not a server, so the
// handler can build a new McpServer for every request. The factory hands each
// server the NOTES binding, so the notes always come from Workers KV, and the
// caller's Identity, which serveMcp() below attached to this request after
// checking the token. Tools get the user, company and role from there only.
//
// It also hands over a callback that publishes notifications/resources/list_changed
// through the handler's notify controls. `handler` is only read when a note is
// created or deleted, long after this line has run, so using it inside its own
// factory is safe. The notification reaches only clients holding a
// subscriptions/listen stream open on this same Worker instance: the notify
// bus lives in this instance's memory and is not shared between instances.
const handler = createMcpHandler(
  ({ authInfo }) =>
    createServer({
      notes: bindings.NOTES,
      identity: identityFromAuthInfo(authInfo),
      onNotesChanged: () => handler.notify.resourcesChanged(),
      listMembers: d1ListMembers(bindings.AUTH_DB),
    }),
  { route: "/mcp", corsOptions: { exposeHeaders: EXPOSED_HEADERS } },
);

// Runs for a request whose token requireMcpAuth has already verified
// (signature, issuer, audience /mcp, expiry). We add our own checks, then
// pass the request to the MCP handler with the caller's Identity attached.
async function serveMcp(request: Request, claims: Record<string, unknown>): Promise<Response> {
  const result = await resolveIdentity(claims, bindings.AUTH_DB);
  if (!result.ok) return forbiddenResponse(result.reason);

  const token = request.headers.get("Authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
  return handler.fetch(request, { authInfo: toAuthInfo(token, claims, result.identity, MCP_RESOURCE) });
}

// The token check in front of /mcp, built with Better Auth on first use. A
// request without a valid token gets a 401 whose WWW-Authenticate header
// points to /.well-known/oauth-protected-resource, which is how Claude and
// ChatGPT find out where to sign the user in.
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function getProtectedMcp() {
  protectedMcp ??= requireMcpAuth(getAuth(), serveMcp, { resource: MCP_RESOURCE, issuer: ISSUER });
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
} satisfies ExportedHandler<Env>;
