// Sending one signed webhook, safely. Everything that leaves this server for
// an address a client chose goes through this file: the verification
// handshake and every event.
//
// The danger is SSRF (server-side request forgery): someone gives an address
// that is really inside a private network, and our server fetches it for them.
// We don't rely on the platform to stop that. Each send checks:
//   1. the URL itself: https, port 443, a real host name (checkWebhookUrl);
//   2. what that name points to right now: every address must be public
//      (checkPublicHost). A name can be changed after the subscription was
//      made, so this runs before every send, not only once;
//   3. redirects are never followed, because a public host could send us on to
//      a private one.
// What remains: between check 2 and the connection, the name is looked up a
// second time, by the platform. A Worker's fetch can't be told which address
// to use, so someone who changes the answer in that moment could slip past.
// Cloudflare's own network doesn't route a Worker's fetch to private
// addresses, which covers it, but that part is theirs, not ours (NOTES.md).

// The only words about a failure that ever leave this file (the spec's list).
// A client must not learn what an address answered, or our server would be a
// way to look around inside a network.
export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

export type SendResult = { ok: true; body: string } | { ok: false; error: DeliveryError; status: number | null };

// How long one lookup or one POST may take, its answer included.
const DNS_TIMEOUT_MS = 5_000;
const POST_TIMEOUT_MS = 8_000;
// The most we read of an answer: a challenge echo is far smaller.
const MAX_ANSWER_BYTES = 4_096;
const MAX_URL_LENGTH = 2_000;

// ---- 1. The URL ------------------------------------------------------------------

// Names that only mean something inside a network, or nowhere at all.
const PRIVATE_SUFFIXES = ["localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "corp", "private", "arpa", "test", "example", "invalid", "onion", "alt"];

// Returns the URL in its normal form, or says what is wrong with it.
// ownHost: this server's own host. Events sent to ourselves help no one.
export function checkWebhookUrl(text: string, ownHost?: string): { ok: true; url: string; host: string } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false, reason }) as const;
  if (text.length > MAX_URL_LENGTH) return no(`delivery.url may be at most ${MAX_URL_LENGTH} characters.`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return no("delivery.url is not a valid URL.");
  }
  if (url.protocol !== "https:") return no("delivery.url must use https.");
  if (url.username || url.password) return no("delivery.url must not contain a user name or password.");
  // The URL parser drops :443 as the default, so any port left is another one.
  if (url.port) return no("delivery.url must use the standard https port, 443.");
  if (url.hash) return no("delivery.url must not contain a #fragment.");
  // Lower-cased by the parser, which also turns every spelling of an IPv4
  // address (0x7f.1, 2130706433, 127.1) into plain 127.0.0.1.
  const host = url.hostname.replace(/\.$/, "");
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return no("delivery.url must use a host name, not an IP address.");
  const labels = host.split(".");
  if (labels.length < 2 || PRIVATE_SUFFIXES.includes(labels.at(-1) ?? "")) return no("delivery.url must use a public host name.");
  if (ownHost && host === ownHost) return no("delivery.url must not be this server's own address.");
  url.hostname = host;
  return { ok: true, url: url.href, host };
}

// ---- 2. Where the name points ------------------------------------------------------

// The IPv4 ranges that are not public, from IANA's special-purpose registry.
const PRIVATE_V4: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // shared, behind a carrier's NAT
  ["127.0.0.0", 8], // this machine
  ["169.254.0.0", 16], // link-local, where clouds keep their metadata service
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // old 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
];

function v4Number(address: string): number | null {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)?.slice(1).map(Number);
  if (!parts || parts.some((n) => n > 255)) return null;
  return parts.reduce((all, n) => all * 256 + n, 0);
}

// Whether an address may be contacted. Anything we can't read is refused.
export function isPublicAddress(address: string): boolean {
  const v4 = v4Number(address);
  if (v4 !== null) {
    return !PRIVATE_V4.some(([base, bits]) => Math.floor(v4 / 2 ** (32 - bits)) === Math.floor((v4Number(base) ?? 0) / 2 ** (32 - bits)));
  }
  // IPv6: public addresses are all in 2000::/3, so everything else (::1,
  // fc00::/7, fe80::/10, an IPv4 address written as ::ffff:10.0.0.1) is out.
  // Inside it, these are not ordinary public addresses.
  const groups = v6Groups(address);
  if (!groups) return false;
  const [a = 0, b = 0] = groups;
  if (a < 0x2000 || a > 0x3fff) return false;
  if (a === 0x2001 && b < 0x0200) return false; // protocol assignments, Teredo
  if (a === 0x2001 && b === 0x0db8) return false; // documentation
  if (a === 0x2002) return false; // 6to4: wraps an IPv4 address
  if (a === 0x3fff && b < 0x1000) return false; // documentation
  return true;
}

function v6Groups(address: string): number[] | null {
  if (!/^[0-9a-f:]+$/i.test(address) || !address.includes(":")) return null;
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const read = (half: string | undefined) => (half ? half.split(":") : []);
  const [head, tail] = [read(halves[0]), read(halves[1])];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? groups.map((g) => parseInt(g, 16)) : null;
}

// Looks the name up (A and AAAA, over HTTPS, at Cloudflare's public resolver)
// and refuses it if ANY answer is not public: with one public and one private
// answer, the connection could go to either. Only the host name is sent.
export async function checkPublicHost(host: string): Promise<{ ok: true } | { ok: false; error: DeliveryError }> {
  try {
    const answers = await Promise.all([lookUp(host, "A"), lookUp(host, "AAAA")]);
    const addresses = answers.flat();
    return addresses.length > 0 && addresses.every(isPublicAddress) ? { ok: true } : { ok: false, error: "connection_refused" };
  } catch (error) {
    return { ok: false, error: errorCategory(error) };
  }
}

async function lookUp(host: string, type: "A" | "AAAA"): Promise<string[]> {
  const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
    headers: { accept: "application/dns-json" },
    redirect: "manual",
    signal: AbortSignal.timeout(DNS_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("The DNS lookup failed.");
  const { Answer = [] } = (await response.json()) as { Answer?: { type: number; data: string }[] };
  // 1 is an A record and 28 an AAAA. A CNAME (5) only names the next step; the
  // addresses it ends in are in the same answer.
  return Answer.filter((a) => a.type === (type === "A" ? 1 : 28)).map((a) => a.data);
}

// ---- 3. The signed POST ---------------------------------------------------------------

// A Standard Webhooks secret: "whsec_" and the base64 of 24 to 64 bytes. The
// client makes it, so its receiver can check the very first POST.
export function secretBytes(secret: string): Uint8Array<ArrayBuffer> | null {
  const base64 = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret)?.[1];
  if (!base64) return null;
  try {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

// "v1,<base64 HMAC-SHA256 of id.timestamp.body>", one per secret, separated by
// spaces: two while a client is changing its secret.
export async function signatureHeader(secrets: string[], id: string, timestamp: number, body: string): Promise<string> {
  const signatures = await Promise.all(
    secrets.map(async (secret) => {
      const bytes = secretBytes(secret);
      if (!bytes) throw new Error("A stored webhook secret is not valid.");
      const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const signed = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
      return `v1,${btoa(String.fromCharCode(...signed))}`;
    }),
  );
  return signatures.join(" ");
}

export interface SignedPost {
  url: string;
  // The same on every retry, so the receiver can drop a repeat.
  webhookId: string;
  subscriptionId: string;
  secrets: string[];
  body: string;
}

// Checks the URL and its addresses again, signs, sends, and sums up the
// answer. Never throws for anything the other side does.
export async function sendSigned(post: SignedPost): Promise<SendResult> {
  const checked = checkWebhookUrl(post.url);
  if (!checked.ok) return { ok: false, error: "connection_refused", status: null };
  const host = await checkPublicHost(checked.host);
  if (!host.ok) return { ok: false, error: host.error, status: null };

  // A fresh timestamp and signature on each try: receivers refuse old ones.
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signatureHeader(post.secrets, post.webhookId, timestamp, post.body);
  try {
    const response = await fetch(checked.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": post.webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signature,
        "x-mcp-subscription-id": post.subscriptionId,
      },
      body: post.body,
      // A redirect comes back to us as an ordinary 3xx answer, which is a
      // failure below. It is never followed.
      redirect: "manual",
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (response.ok) return { ok: true, body: await readStart(response) };
    await response.body?.cancel();
    // A 3xx counts as http_4xx: the spec has no category for it, and like a
    // 4xx it is the receiver's to fix.
    return { ok: false, error: response.status >= 500 ? serverErrorCategory(response.status) : "http_4xx", status: response.status };
  } catch (error) {
    return { ok: false, error: errorCategory(error), status: null };
  }
}

// Cloudflare answers with these when it could not reach the receiver at all.
function serverErrorCategory(status: number): DeliveryError {
  if (status === 521 || status === 523 || status === 530) return "connection_refused";
  if (status === 522 || status === 524) return "timeout";
  if (status === 525 || status === 526) return "tls_error";
  return "http_5xx";
}

function errorCategory(error: unknown): DeliveryError {
  if (!(error instanceof Error)) return "connection_refused";
  if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
  return /\b(tls|ssl|certificate)\b/i.test(error.message) ? "tls_error" : "connection_refused";
}

async function readStart(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  for (let size = 0; size < MAX_ANSWER_BYTES; ) {
    const { done, value } = await reader.read();
    if (done) return text;
    size += value.length;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text.slice(0, MAX_ANSWER_BYTES);
}

// ---- The verification handshake ------------------------------------------------------

// Before any event goes to a URL, its owner must show they want it: we POST a
// random challenge and they must answer with it. Without this, anyone could
// point our events at a stranger's site.
export async function verifyEndpoint(url: string, subscriptionId: string, secret: string): Promise<{ ok: true } | { ok: false; error: DeliveryError }> {
  const challenge = crypto.randomUUID() + crypto.randomUUID();
  const result = await sendSigned({
    url,
    webhookId: `msg_verification_${crypto.randomUUID()}`,
    subscriptionId,
    secrets: [secret],
    body: JSON.stringify({ type: "verification", challenge }),
  });
  if (!result.ok) return { ok: false, error: result.error };
  let echoed: unknown;
  try {
    echoed = (JSON.parse(result.body) as { challenge?: unknown } | null)?.challenge;
  } catch {
    echoed = undefined;
  }
  return typeof echoed === "string" && sameText(echoed, challenge) ? { ok: true } : { ok: false, error: "challenge_failed" };
}

// Compares every byte whatever the first difference, so the time taken says
// nothing about how much was right.
function sameText(a: string, b: string): boolean {
  const [x, y] = [new TextEncoder().encode(a), new TextEncoder().encode(b)];
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}
