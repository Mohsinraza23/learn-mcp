import { vi } from "vitest";
import { secretBytes } from "../src/events/webhook";

// The Internet, for the event tests: no request leaves the test. It answers
// the DNS lookups src/events/webhook.ts makes, and plays webhook receivers that
// behave like ChatGPT's: check the signature, echo the challenge, remember
// what arrived.

export interface Received {
  host: string;
  headers: Record<string, string>;
  body: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a webhook's JSON
  raw: string;
  redirect: RequestInit["redirect"];
}

export interface Receiver {
  // Every POST that reached it, the challenges included.
  posts: Received[];
  // Only the events.
  events(): Received[];
  // Set to answer events with something else than 200.
  answer: (() => Response | Promise<Response>) | null;
  // false: answers the challenge without echoing it.
  echo: boolean;
}

export const PUBLIC_IP = "93.184.215.14";

export function fakeNetwork() {
  const receivers = new Map<string, Receiver>();
  const dns = new Map<string, string[]>();
  // Every address our code asked for, in order.
  const asked: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    asked.push(url.href);
    if (url.hostname === "cloudflare-dns.com") {
      const v6 = url.searchParams.get("type") === "AAAA";
      const addresses = dns.get(url.searchParams.get("name") ?? "") ?? [];
      return Response.json({ Status: 0, Answer: addresses.filter((a) => a.includes(":") === v6).map((data) => ({ type: v6 ? 28 : 1, data })) });
    }
    const receiver = receivers.get(url.hostname);
    if (!receiver) throw new TypeError("Network connection lost.");
    const raw = String(init?.body ?? "");
    const post: Received = { host: url.hostname, headers: Object.fromEntries(new Headers(init?.headers)), body: JSON.parse(raw), raw, redirect: init?.redirect };
    receiver.posts.push(post);
    if (post.body.type === "verification") return Response.json(receiver.echo ? { challenge: post.body.challenge } : { ok: true });
    return receiver.answer ? receiver.answer() : new Response(null, { status: 204 });
  });

  return {
    asked,
    dns,
    // A new receiver at its own host name, which resolves to a public address.
    receiver(addresses: string[] = [PUBLIC_IP]): Receiver & { host: string; url: string } {
      const host = `hooks-${crypto.randomUUID().slice(0, 8)}.example.com`;
      const receiver: Receiver = { posts: [], echo: true, answer: null, events: () => receiver.posts.filter((p) => p.body.type === undefined) };
      receivers.set(host, receiver);
      dns.set(host, addresses);
      return Object.assign(receiver, { host, url: `https://${host}/mcp` });
    },
  };
}
export type FakeNetwork = ReturnType<typeof fakeNetwork>;

export function newSecret(bytes = 32): string {
  return `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))))}`;
}

// Checks a delivery the way a receiver should: the HMAC over the raw body, with
// any of the signatures in the header. Written apart from the server's own code.
export async function signedBy(post: Received, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", secretBytes(secret) as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const content = new TextEncoder().encode(`${post.headers["webhook-id"]}.${post.headers["webhook-timestamp"]}.${post.raw}`);
  const checks = (post.headers["webhook-signature"] ?? "").split(" ").map((signature) =>
    crypto.subtle.verify(
      "HMAC",
      key,
      Uint8Array.from(atob(signature.replace(/^v1,/, "")), (c) => c.charCodeAt(0)),
      content,
    ),
  );
  return (await Promise.all(checks)).includes(true);
}
