import { describe, expect, it } from "vitest";
import { assertStrongSecret } from "../src/auth/config";
import {
  authorizeQuery,
  BASE,
  base64url,
  Browser,
  connectNewUser,
  mcpRequest,
  pkce,
  registerClient,
  RESOURCE,
  signedQueryOf,
  worker,
} from "./helpers";

// The security review's checks: tokens, redirect URIs, secrets, rate limits,
// cross-site requests and CORS. Each test is one attack, and what stops it.

const ATTACKER = "https://attacker.example";

// ---- Tokens -----------------------------------------------------------------

// Splits a JWT into its three parts, decoding the payload.
function partsOf(token: string) {
  const [header = "", payload = "", signature = ""] = token.split(".");
  const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
  return { header, payload: JSON.parse(json) as Record<string, unknown>, signature };
}
const encodeJson = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));

describe("access tokens", () => {
  it("refuses a real token whose claims were changed (another company)", async () => {
    const { accessToken } = await connectNewUser();
    const { header, payload, signature } = partsOf(accessToken);
    const forged = `${header}.${encodeJson({ ...payload, org_id: "someone-elses-company" })}.${signature}`;
    expect((await mcpRequest(forged, "tools/list")).status).toBe(401);
  });

  it("refuses an unsigned token (alg none), even with the right claims", async () => {
    const { accessToken } = await connectNewUser();
    const { payload } = partsOf(accessToken);
    const unsigned = `${encodeJson({ alg: "none", typ: "JWT" })}.${encodeJson(payload)}.`;
    expect((await mcpRequest(unsigned, "tools/list")).status).toBe(401);
  });

  it("refuses a token signed with another key", async () => {
    const { accessToken } = await connectNewUser();
    const { header, payload } = partsOf(accessToken);
    const key = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const signingInput = `${header}.${encodeJson(payload)}`;
    const signature = new Uint8Array(
      await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, new TextEncoder().encode(signingInput)),
    );
    expect((await mcpRequest(`${signingInput}.${base64url(signature)}`, "tools/list")).status).toBe(401);
  });

  it("rotates refresh tokens, and refuses an old one the moment it has been used", async () => {
    const { browser, clientId, refreshToken } = await connectNewUser();
    expect(refreshToken).toBeTruthy();
    const refresh = () =>
      browser.call("/api/auth/oauth2/token", {
        method: "POST",
        form: { grant_type: "refresh_token", refresh_token: refreshToken ?? "", client_id: clientId, resource: RESOURCE },
      });

    const first = await refresh();
    expect(first.status).toBe(200);
    expect(first.data.refresh_token).not.toBe(refreshToken);
    expect((await mcpRequest(first.data.access_token, "tools/list")).status).toBe(200);

    // A stolen copy of the old one is useless, with no grace period.
    const replay = await refresh();
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.data.access_token).toBeUndefined();
  });
});

// ---- Redirect URIs ----------------------------------------------------------

describe("redirect URIs", () => {
  it.each([
    ["plain http on a public host", `http://attacker.example/callback`],
    ["a javascript: URI", "javascript:alert(1)"],
    ["a data: URI", "data:text/html,hi"],
    ["a fragment", "https://app.example/callback#x"],
    ["credentials in the URL", "https://user:pass@app.example/callback"],
  ])("refuses to register %s", async (_name, uri) => {
    const registered = await registerClient(new Browser(), [uri]);
    expect(registered.status).toBe(400);
  });

  it("never sends a code to a redirect URI the client didn't register", async () => {
    const browser = new Browser();
    const registered = await registerClient(browser);
    const { challenge } = await pkce();
    const query = authorizeQuery(registered.data.client_id, challenge, { redirect_uri: `${ATTACKER}/steal` });
    const response = await browser.call(`/api/auth/oauth2/authorize?${query}`);
    const next = response.location ?? (typeof response.data === "object" ? (response.data?.url ?? "") : "");
    expect(next.startsWith(ATTACKER)).toBe(false);
    expect(next).not.toContain("/sign-in");
  });
});

// ---- Secret -----------------------------------------------------------------

describe("BETTER_AUTH_SECRET", () => {
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["shorter than 32 characters", "too-short-0123456789"],
    ["still the .dev.vars.example value", "replace-with-a-random-32-byte-value"],
  ])("stops the Worker from starting when it is %s", (_name, secret) => {
    expect(() => assertStrongSecret(secret)).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("accepts a generated one", () => {
    const generated = base64url(crypto.getRandomValues(new Uint8Array(32)));
    expect(() => assertStrongSecret(generated)).not.toThrow();
  });
});

// ---- Password guessing ------------------------------------------------------

describe("rate limits on sign-in", () => {
  const guess = (browser: Browser, headers: Record<string, string> = {}) =>
    browser.call("/api/auth/sign-in/email", {
      method: "POST",
      json: { email: "victim@example.test", password: "wrong-password-1" },
      headers,
    });

  it("allows three sign-in attempts per 10 seconds from one address, counted by cf-connecting-ip", async () => {
    const guesser = new Browser();
    for (let i = 0; i < 3; i++) expect((await guess(guesser)).status).not.toBe(429);
    expect((await guess(guesser)).status).toBe(429);

    // Changing x-forwarded-for doesn't help: only Cloudflare's header counts.
    expect((await guess(guesser, { "x-forwarded-for": "198.51.100.7" })).status).toBe(429);

    // Someone else, at another address, is not blocked.
    expect((await guess(new Browser())).status).not.toBe(429);
  });
});

// ---- Cross-site requests ----------------------------------------------------

describe("cross-site requests to the cookie-based routes", () => {
  it("refuses a sign-in posted from another site", async () => {
    const response = await new Browser().call("/api/auth/sign-in/email", {
      method: "POST",
      json: { email: "someone@example.test", password: "test-password-123" },
      headers: { origin: ATTACKER },
    });
    expect(response.status).toBe(403);
  });

  it("refuses consent posted from another site, even with the user's cookies", async () => {
    // A user part-way through connecting, sitting on the consent page.
    const browser = new Browser();
    const registered = await registerClient(browser);
    const { challenge } = await pkce();
    const authorize = await browser.call(
      `/api/auth/oauth2/authorize?${authorizeQuery(registered.data.client_id, challenge)}`,
    );
    const signUp = await browser.call("/api/auth/sign-up/email", {
      method: "POST",
      json: {
        name: "Victim",
        email: `victim-${crypto.randomUUID()}@example.test`,
        password: "test-password-123",
        oauth_query: signedQueryOf(authorize.location ?? authorize.data.url),
      },
    });
    const oauthQuery = signedQueryOf(signUp.data.url);

    // Another site makes the browser post "Allow": refused.
    const forged = await browser.call("/api/auth/oauth2/consent", {
      method: "POST",
      json: { accept: true, oauth_query: oauthQuery },
      headers: { origin: ATTACKER },
    });
    expect(forged.status).toBe(403);
    expect(JSON.stringify(forged.data)).not.toContain("code=");

    // The same request from our own consent page works, so the refusal above
    // was about where it came from.
    const genuine = await browser.call("/api/auth/oauth2/consent", {
      method: "POST",
      json: { accept: true, oauth_query: oauthQuery },
    });
    expect(new URL(genuine.data.url).searchParams.get("code")).toBeTruthy();
  });
});

// ---- CORS -------------------------------------------------------------------

describe("CORS", () => {
  it("lets a web page read the 401 challenge from /mcp, without cookies", async () => {
    const response = await mcpRequest(undefined, "tools/list", {}, false, { Origin: ATTACKER });
    expect(response.status).toBe(401);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
    expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  });

  it("lets a web page read the discovery documents", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server/api/auth"]) {
      const response = await worker(new Request(`${BASE}${path}`, { headers: { Origin: ATTACKER } }));
      expect(response.status).toBe(200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    }
  });

  it("never lets another site read a signed-in user's session", async () => {
    const { browser } = await connectNewUser();
    const response = await browser.call("/api/auth/get-session", { headers: { origin: ATTACKER } });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  });
});

// ---- Consent page -----------------------------------------------------------

describe("the consent page", () => {
  it("has places for the app's verified status and where it will send the user", async () => {
    const response = await worker(new Request(`${BASE}/consent`));
    const html = await response.text();
    expect(html).toContain('id="verified"');
    expect(html).toContain('id="redirect"');
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });
});
