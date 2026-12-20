import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// The hosts whose Client ID Metadata Documents we accept. An AI app proves who
// it is by publishing a JSON document at an HTTPS URL on its own domain and
// using that URL as its client_id, so this list is "which apps may connect
// through CIMD". Anything else can still use Dynamic Client Registration.
//
// Check the exact host before adding one: a rejected client_id is logged below,
// so the first connection from a new app shows which host it uses.
export const ALLOWED_CIMD_HOSTS: ReadonlySet<string> = new Set(["claude.ai", "chatgpt.com"]);

export function isAllowedCimdUrl(clientIdUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(clientIdUrl);
  } catch {
    return false;
  }
  const allowed = url.protocol === "https:" && ALLOWED_CIMD_HOSTS.has(url.hostname);
  if (!allowed) console.warn("CIMD client_id refused: host not on the allowlist", { host: url.hostname });
  return allowed;
}

// How Better Auth's CIMD plugin fetches a client's metadata document (and its
// keys, if it has any). The plugin itself enforces the 5-second timeout, the
// 5 KB size limit and the document checks; this function only has to send the
// request without following redirects.
//
// redirect: "manual" hands any 301, 302, 303, 307 or 308 back to the plugin,
// which refuses it, so a trusted host can't bounce us to some other address.
// A 304 Not Modified is not a redirect and passes through, because the plugin
// revalidates a cached document with If-None-Match.
//
// Why not the plugin's own fetcher? @better-auth/cimd/node pins the DNS answer
// and refuses private addresses, which needs Node's network APIs. A Worker
// can't resolve DNS itself, so we rely on two other things instead: requests
// from a Worker leave from Cloudflare's network, not yours, so they can't reach
// a private address on your machine or LAN; and the allowlist above means we
// only ever fetch from claude.ai and chatgpt.com.
export const fetchClientMetadataResource: ClientMetadataResourceFetch = (input, init) =>
  fetch(input, { ...init, redirect: "manual" });
