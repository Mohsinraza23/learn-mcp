import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/auth/cimd-fetch";
import { authorizeQuery, Browser, pkce } from "./helpers";

// Client ID Metadata Documents: an app's client_id is an https URL, and Better
// Auth's cimd() plugin fetches the JSON document there through our fetcher
// (src/auth/cimd-fetch.ts). These tests replace the network with a fake one,
// so no request leaves the test, and check two things:
// - a redirect (301, 302, 303, 307, 308) is never followed, so an allowed host
//   can't bounce the fetch to another address, and the app is refused;
// - a 304 Not Modified still works, because the plugin revalidates a cached
//   document with If-None-Match.

const CIMD_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

// A fresh client_id on an allowlisted host for each test, so no test sees
// another test's cache entry.
const newClientId = () => `https://claude.ai/oauth/test-${crypto.randomUUID()}.json`;

function metadataDocument(clientId: string) {
  return {
    client_id: clientId,
    client_name: "Test CIMD app",
    redirect_uris: [CIMD_REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

interface FetchCall {
  url: string;
  redirect: RequestInit["redirect"];
  ifNoneMatch: string | null;
}

// Replaces the global fetch the Worker uses. `respond` decides the answer;
// every call is recorded.
function fakeNetwork(respond: (url: string, call: number) => Response) {
  const calls: FetchCall[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, redirect: init?.redirect, ifNoneMatch: new Headers(init?.headers).get("if-none-match") });
    return respond(url, calls.length);
  });
  return calls;
}

// Starts an authorization for this client_id, as Claude would.
async function authorize(clientId: string) {
  const { challenge } = await pkce();
  const query = authorizeQuery(clientId, challenge, { redirect_uri: CIMD_REDIRECT });
  const response = await new Browser().call(`/api/auth/oauth2/authorize?${query}`);
  const next: string = response.location ?? (typeof response.data === "object" ? response.data?.url : undefined) ?? "";
  return { ...response, next };
}

async function storedClient(clientId: string) {
  return env.AUTH_DB.prepare('SELECT "clientId" FROM "oauthClient" WHERE "clientId" = ?1').bind(clientId).first();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("our CIMD fetcher", () => {
  it("always asks fetch not to follow redirects, whatever it is given", async () => {
    const calls = fakeNetwork(() => new Response("{}"));
    await fetchClientMetadataResource("https://claude.ai/doc.json", { redirect: "follow" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe("manual");
  });
});

describe("a Client ID Metadata Document behind a redirect", () => {
  it.each([301, 302, 303, 307, 308])("is refused on a %i, and the redirect is not followed", async (status) => {
    const clientId = newClientId();
    const calls = fakeNetwork(
      () => new Response(null, { status, headers: { location: "https://attacker.example/metadata.json" } }),
    );

    const result = await authorize(clientId);

    // Fetched once, from the client_id itself, without following redirects.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(clientId);
    expect(calls[0]?.redirect).toBe("manual");
    expect(calls.some((call) => call.url.includes("attacker.example"))).toBe(false);

    // The app is refused: no sign-in page, and no client saved.
    expect(result.next).not.toContain("/sign-in");
    expect(result.next.startsWith(CIMD_REDIRECT)).toBe(false);
    expect(await storedClient(clientId)).toBeNull();
  });
});

describe("a cached Client ID Metadata Document", () => {
  it("is revalidated with If-None-Match, and a 304 Not Modified is accepted", async () => {
    const clientId = newClientId();
    const etag = '"v1"';
    const calls = fakeNetwork((_url, call) =>
      call === 1
        ? Response.json(metadataDocument(clientId), {
            // no-cache: keep it, but ask again before each use.
            headers: { etag, "cache-control": "no-cache" },
          })
        : new Response(null, { status: 304, headers: { etag } }),
    );

    const first = await authorize(clientId);
    expect(first.next).toContain("/sign-in");
    expect(await storedClient(clientId)).not.toBeNull();

    // The plugin fetches one client's document at most once a second.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    const second = await authorize(clientId);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.ifNoneMatch).toBe(etag);
    expect(calls[1]?.redirect).toBe("manual");
    expect(second.next).toContain("/sign-in");
  });

  it("is refused if a 304 comes back when nothing is cached", async () => {
    const clientId = newClientId();
    fakeNetwork(() => new Response(null, { status: 304 }));
    const result = await authorize(clientId);
    expect(result.next).not.toContain("/sign-in");
    expect(await storedClient(clientId)).toBeNull();
  });
});
