import { exports } from "cloudflare:workers";
import { expect } from "vitest";

// Helpers for the tests that go through the whole Worker, as Claude or ChatGPT
// would: register a client, sign a user up, consent, get a real access token
// from Better Auth, then call /mcp with it. BETTER_AUTH_URL is
// http://localhost:8787 in tests (vitest.config.ts).
export const BASE = "http://localhost:8787";
export const RESOURCE = `${BASE}/mcp`;
// Everything an app may ask for. connectNewUser({ accept: ... }) unticks some.
export const ALL_SCOPES = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin";
export const REDIRECT = "http://localhost:9999/callback";

// The Worker under test, through its own main module. cf's generated types
// allow for a Worker without a default export; this one always has one.
export const worker = (request: Request) => {
  const main = exports.default;
  if (!main) throw new Error("src/index.ts has no default export.");
  return main.fetch(request);
};

// A random documentation address (2001:db8::/32), different in its first 64
// bits, because Better Auth counts IPv6 rate limits per /64 network.
export function randomIp(): string {
  const group = () => Math.floor(Math.random() * 0x10000).toString(16);
  return `2001:db8:${group()}:${group()}::1`;
}

// One browser: keeps the cookies Better Auth sets, like a real one would, and
// comes from one IP address, sent the way Cloudflare sends it (cf-connecting-ip).
export class Browser {
  private cookies = new Map<string, string>();
  constructor(readonly ip: string = randomIp()) {}

  async call(
    path: string,
    init: { method?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {},
  ) {
    const headers = new Headers({ origin: BASE, accept: "application/json", "cf-connecting-ip": this.ip });
    if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    let body: string | undefined;
    if (init.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(init.json);
    } else if (init.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(init.form).toString();
    }
    for (const [name, value] of Object.entries(init.headers ?? {})) headers.set(name, value);
    const response = await worker(
      new Request(new URL(path, BASE), { method: init.method ?? "GET", headers, body, redirect: "manual" }),
    );
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await response.text();
    let data: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON from Better Auth, shape varies by endpoint
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: response.status, headers: response.headers, location: response.headers.get("location"), data };
  }
}

// The signed part of a page URL's query, as our pages send it back.
export function signedQueryOf(url: string): string {
  const params = new URL(url, BASE).searchParams;
  const names = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of params) if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
  return signed.toString();
}

export async function pkce() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64url(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge: base64url(digest) };
}

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Registers a public client through Dynamic Client Registration.
export async function registerClient(browser: Browser, redirectUris: string[] = [REDIRECT]) {
  return browser.call("/api/auth/oauth2/register", {
    method: "POST",
    json: {
      client_name: "Vitest client",
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  });
}

// The query string of an authorization request.
export function authorizeQuery(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: ALL_SCOPES,
    state: "test",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    ...extra,
  });
}

// Signs a new user up through the OAuth flow and returns their tokens.
// With withResource false, the client asks for no resource, as a client that
// doesn't follow the MCP spec would: Better Auth then issues an opaque token
// that isn't bound to /mcp.
// accept: the scopes the user leaves ticked on the consent page (all if left out).
export async function connectNewUser({ withResource = true, accept }: { withResource?: boolean; accept?: string } = {}) {
  const browser = new Browser();
  const registered = await registerClient(browser);
  expect(registered.status).toBe(201);
  const clientId: string = registered.data.client_id;

  const { verifier, challenge } = await pkce();
  const query = authorizeQuery(clientId, challenge);
  if (!withResource) query.delete("resource");
  const authorize = await browser.call(`/api/auth/oauth2/authorize?${query}`);
  const signInPage: string = authorize.location ?? authorize.data.url;

  const email = `user-${crypto.randomUUID()}@example.test`;
  const signUp = await browser.call("/api/auth/sign-up/email", {
    method: "POST",
    json: { name: "Test User", email, password: "test-password-123", oauth_query: signedQueryOf(signInPage) },
  });
  expect(signUp.status).toBe(200);
  const consent = await browser.call("/api/auth/oauth2/consent", {
    method: "POST",
    json: { accept: true, ...(accept !== undefined ? { scope: accept } : {}), oauth_query: signedQueryOf(signUp.data.url) },
  });
  const code = new URL(consent.data.url).searchParams.get("code");
  expect(code).toBeTruthy();

  const token = await browser.call("/api/auth/oauth2/token", {
    method: "POST",
    form: {
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      ...(withResource ? { resource: RESOURCE } : {}),
    },
  });
  expect(token.status).toBe(200);

  const session = await browser.call("/api/auth/get-session");
  const companies = await browser.call("/api/auth/organization/list");
  return {
    browser,
    clientId,
    email,
    accessToken: token.data.access_token as string,
    refreshToken: token.data.refresh_token as string | undefined,
    userId: session.data.user.id as string,
    orgId: companies.data[0].id as string,
  };
}

// Connects a user who is already signed in (in this browser) and belongs to
// more than one company, choosing `orgId` on the choose-a-company page, the
// way /select-company does it. Returns an access token for that company:
// the only way a user works in another company is a new connection like this.
export async function connectToCompany(browser: Browser, orgId: string): Promise<string> {
  const registered = await registerClient(browser);
  expect(registered.status).toBe(201);
  const clientId: string = registered.data.client_id;
  const { verifier, challenge } = await pkce();
  const authorize = await browser.call(`/api/auth/oauth2/authorize?${authorizeQuery(clientId, challenge)}`);
  const selectPage: string = authorize.location ?? authorize.data.url;
  expect(new URL(selectPage, BASE).pathname).toBe("/select-company");

  const active = await browser.call("/api/auth/organization/set-active", { method: "POST", json: { organizationId: orgId } });
  expect(active.status).toBe(200);
  const continued = await browser.call("/api/auth/oauth2/continue", {
    method: "POST",
    json: { postLogin: true, oauth_query: signedQueryOf(selectPage) },
  });
  expect(continued.status, JSON.stringify(continued.data)).toBe(200);
  const consent = await browser.call("/api/auth/oauth2/consent", {
    method: "POST",
    json: { accept: true, oauth_query: signedQueryOf(continued.data.url) },
  });
  const code = new URL(consent.data.url).searchParams.get("code");
  expect(code, JSON.stringify(consent.data)).toBeTruthy();
  const token = await browser.call("/api/auth/oauth2/token", {
    method: "POST",
    form: { grant_type: "authorization_code", code: code ?? "", redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: RESOURCE },
  });
  expect(token.status).toBe(200);
  return token.data.access_token as string;
}

// The Mcp-Name header for a request: the name, the URI of resources/read, or
// the task ID of tasks/*.
// Leaving it out where the body names one is a header/body mismatch (-32020).
function mcpNameHeader(params: Record<string, unknown>): Record<string, string> {
  const name = typeof params.name === "string" ? params.name : typeof params.uri === "string" ? params.uri : typeof params.taskId === "string" ? params.taskId : undefined;
  return name === undefined ? {} : { "Mcp-Name": name };
}

// Since step 16 a tool that can't be undone first asks, and does its work on a
// second call. mcpRequest() plays a user who always says yes, in a form or
// through the two-call fallback, so the tests of earlier steps still test what those tools
// do. The confirmations themselves are tested with askMcp(), which sends one
// request and nothing more (test/confirm.test.ts).
export async function mcpRequest(...args: Parameters<typeof askMcp>): Promise<Response> {
  const [token, method, params = {}, ...rest] = args;
  let first = await askMcp(token, method, params, ...rest);
  // A long test can pass the per-minute request limit (test/limits.test.ts).
  // Wait as a well-behaved client does, then carry on.
  if (first.status === 429) {
    await scheduler.wait(Number(first.headers.get("Retry-After")) * 1000);
    first = await askMcp(token, method, params, ...rest);
  }
  if (method !== "tools/call" || first.status !== 200) return first;
  const { result } = (await first.clone().json().catch(() => ({}))) as {
    result?: {
      requestState?: string;
      inputRequests?: { confirm?: { params: { requestedSchema: { properties: { typed: { title: string } } } } } };
      structuredContent?: { confirmation?: { confirmation_token: string } };
    };
  };
  // A client with forms: type the word the form names.
  const title = result?.inputRequests?.confirm?.params.requestedSchema.properties.typed.title;
  if (title) {
    const typed = title.replace(/^Type /, "");
    return askMcp(token, method, { ...params, requestState: result?.requestState, inputResponses: { confirm: { action: "accept", content: { typed } } } }, ...rest);
  }
  // A client without: the second call, with the token.
  const found = result?.structuredContent?.confirmation?.confirmation_token;
  if (!found) return first;
  return askMcp(token, method, { ...params, arguments: { ...(params.arguments as object | undefined), confirmation_token: found } }, ...rest);
}

// An MCP request to /mcp, on the 2026-07-28 protocol or the legacy one.
export function askMcp(
  token: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  legacy = false,
  extraHeaders: Record<string, string> = {},
  // What this client says it supports (2026-07-28 sends it with every request).
  capabilities: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = {
    Host: "localhost",
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    "MCP-Protocol-Version": legacy ? "2025-11-25" : "2026-07-28",
    // 2026-07-28 repeats the method in a header, and the tool or prompt name
    // (or, for resources/read, the URI) in Mcp-Name.
    ...(legacy ? {} : { "Mcp-Method": method, ...mcpNameHeader(params) }),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extraHeaders,
  };
  const body = legacy
    ? params
    : {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        },
      };
  return worker(
    new Request(RESOURCE, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: body }) }),
  );
}
