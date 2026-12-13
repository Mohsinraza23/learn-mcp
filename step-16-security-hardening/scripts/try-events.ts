// Acts as an Events client, to see each event arrive. Claude has no Events
// support yet, so this is how to check the server from outside.
//
//   npm run events:try                       poll the deployed server
//   npm run events:try -- --webhook          receive webhooks, through a temporary tunnel
//   npm run events:try -- --trigger order    also create a small order      -> order.created
//   npm run events:try -- --trigger target   also set a target and reach it -> sales.threshold_reached
//   npm run events:try -- --url http://localhost:8787     a local npm run dev (poll only)
//
// It opens the browser for you to sign in, like any MCP client, and works in
// the company you choose there. Your password never reaches this script, and
// the access token stays in its memory.
//
// --trigger writes to that company's data. "order" adds a real order, TRY-...,
// and "target" also changes the monthly sales target, for which you must be an
// owner or admin. The defaults are the Harbor demo copy's customer and product;
// use --customer and --product for others.
//
// --webhook runs `wrangler tunnel quick-start`, which gives this computer a
// random public https address until the script stops (Wrangler downloads
// Cloudflare's cloudflared program the first time). Only the receiver in
// scripts/webhook-receiver.ts is behind it, and it refuses unsigned requests.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { startReceiver, webhookHandler, type ReceivedEvent } from "./webhook-receiver.ts";

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const base = new URL(option("--url") ?? "https://learn-mcp-step-16.mohsinrazaai90.workers.dev").origin;
const webhook = args.includes("--webhook");
const trigger = option("--trigger");
const customer = option("--customer") ?? "bilal.ahmed@example.com";
const product = option("--product") ?? "Desk organizer";
const EVENTS = ["order.created", "sales.threshold_reached"];
// More often than the server asks for (nextPollMs, a minute), because someone
// is watching. A real client should follow nextPollMs.
const POLL_MS = 5_000;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
class TryError extends Error {}

// ---- Signing in (OAuth with PKCE, as Claude does it) ---------------------------------

async function signIn(): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");

  let give: (code: string) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const code = new Promise<string>((resolve, reject) => {
    give = resolve;
    fail = reject;
  });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    const given = url.searchParams.get("code");
    const good = url.searchParams.get("state") === state && given;
    response.writeHead(good ? 200 : 400, { "content-type": "text/plain" }).end(good ? "Signed in. You can close this tab and go back to the terminal." : "Sign-in failed.");
    if (good) give(given);
    else fail(new TryError(`Sign-in failed: ${url.searchParams.get("error") ?? "unexpected answer"}.`));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const redirect = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/callback`;

  try {
    const client = await postJson<{ client_id?: string }>("/api/auth/oauth2/register", {
      client_name: "Stockroom events test script",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
    if (!client.client_id) throw new TryError("The server did not register this script. Is BETTER_AUTH_SECRET set?");
    const page = `${base}/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirect,
      scope: "openid stockroom:read stockroom:write",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: `${base}/mcp`,
    })}`;
    console.log(`Sign in here if the browser doesn't open by itself:\n${page}\n`);
    if (!args.includes("--no-open")) openBrowser(page);

    const response = await fetch(`${base}/api/auth/oauth2/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: await code,
        redirect_uri: redirect,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: `${base}/mcp`,
      }),
    });
    const { access_token } = (await response.json()) as { access_token?: string };
    if (!access_token) throw new TryError(`The server gave no token (HTTP ${response.status}).`);
    console.log("Signed in.\n");
    return access_token;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new TryError(`${path} answered HTTP ${response.status}.`);
  return (await response.json()) as T;
}

function openBrowser(url: string): void {
  const [command, before] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler"]] : process.platform === "darwin" ? ["open", []] : ["xdg-open", []];
  spawn(command as string, [...(before as string[]), url], { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}

// ---- Calling the server -----------------------------------------------------------------

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

let token = "";
async function rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-events-try", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const body = (await response.json().catch(() => ({}))) as { result?: T; error?: { code: number; message: string } };
  if (body.error) throw new RpcError(body.error.code, body.error.message);
  if (!body.result) throw new TryError(`${method} answered HTTP ${response.status}.`);
  return body.result;
}

async function tool<T>(name: string, toolArgs: Record<string, unknown> = {}): Promise<T> {
  const result = await rpc<{ isError?: boolean; content: { text: string }[]; structuredContent: T }>("tools/call", { name, arguments: toolArgs });
  if (result.isError) throw new TryError(`${name}: ${result.content[0]?.text ?? "failed"}`);
  return result.structuredContent;
}

// ---- Triggering -------------------------------------------------------------------------------

async function triggerEvent(kind: string): Promise<void> {
  if (kind === "target") {
    const now = await tool<{ month_to_date: string | null }>("get_sales_target");
    // With no target yet the month's total isn't known, so ask again after setting one.
    let sold = now.month_to_date;
    if (sold === null) sold = (await tool<{ month_to_date: string }>("set_sales_target", { monthly_target: 9_999_999_999.99 })).month_to_date;
    const target = Math.round((Number(sold) + 0.01) * 100) / 100;
    await tool("set_sales_target", { monthly_target: target });
    console.log(`Set the monthly sales target to ${target.toFixed(2)}, just above this month's sales.`);
  }
  const ref = `TRY-${Date.now().toString(36).toUpperCase()}`;
  await tool("create_order", { order_ref: ref, customer_email: customer, lines: [{ product, quantity: 1 }] });
  console.log(`Created the order ${ref}. Waiting for its event...\n`);
}

function show(event: ReceivedEvent | Omit<ReceivedEvent, "cursor">, how: string): void {
  const seconds = ((Date.now() - Date.parse(event.timestamp)) / 1000).toFixed(1);
  console.log(`ARRIVED ${event.name}, ${how}, ${seconds} s after it happened\n  id    ${event.eventId}\n  data  ${JSON.stringify(event.data)}\n`);
}

// ---- Poll ------------------------------------------------------------------------------------------

async function pollForever(): Promise<void> {
  const cursors = new Map<string, string | null>(EVENTS.map((name) => [name, null]));
  async function once() {
    for (const name of EVENTS) {
      const page = await rpc<{ events: Omit<ReceivedEvent, "cursor">[]; cursor: string }>("events/poll", { name, arguments: {}, cursor: cursors.get(name) ?? null });
      cursors.set(name, page.cursor);
      for (const event of page.events) show(event, "by polling");
    }
  }
  await once(); // the starting cursors, before anything is triggered
  console.log("Polling every 5 seconds. Create an order in Claude, or use --trigger. Ctrl+C stops.\n");
  if (trigger) await triggerEvent(trigger);
  while (!stopping) {
    await wait(POLL_MS);
    if (!stopping) await once();
  }
}

// ---- Webhook ------------------------------------------------------------------------------------------

let tunnel: ChildProcess | undefined;

function openTunnel(port: number): Promise<string> {
  const child = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "tunnel", "quick-start", `http://127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
  tunnel = child;
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new TryError(`The tunnel gave no address in 90 seconds.\n${output.slice(-1_000)}`)), 90_000);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const address = /https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/.exec(output)?.[0];
      if (!address) return;
      clearTimeout(timer);
      resolve(address);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new TryError(`The tunnel stopped.\n${output.slice(-1_000)}`));
    });
  });
}

const subscribed: { name: string; arguments: object; delivery: { url: string } }[] = [];

async function receiveWebhooks(): Promise<void> {
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  const { server, port } = await startReceiver(webhookHandler(secret, { event: (event) => show(event, "by webhook, signature checked"), note: (text) => console.log(text) }));
  server.unref();
  console.log("Opening a temporary tunnel...");
  const url = `${await openTunnel(port)}/events`;
  // A new name takes a moment to exist everywhere. Asking too early can get
  // "no such name" remembered for a while.
  await wait(10_000);

  for (const name of EVENTS) {
    for (let attempt = 1; ; attempt++) {
      try {
        await rpc("events/subscribe", { name, arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null });
        break;
      } catch (error) {
        // -32027: the server could not reach the address yet.
        if (!(error instanceof RpcError) || error.code !== -32027 || attempt === 8) throw error;
        console.log("The server can't reach the tunnel yet. Trying again in 15 seconds...");
        await wait(15_000);
      }
    }
    subscribed.push({ name, arguments: {}, delivery: { url } });
    console.log(`Subscribed to ${name}.`);
  }
  console.log("\nWaiting for webhooks. Create an order in Claude, or use --trigger. Ctrl+C stops.\n");
  if (trigger) await triggerEvent(trigger);
  while (!stopping) await wait(1_000);
}

// ---- Stopping ------------------------------------------------------------------------------------------------

let stopping = false;
async function cleanUp(): Promise<void> {
  for (const subscription of subscribed.splice(0)) await rpc("events/unsubscribe", subscription).catch(() => console.log(`Could not unsubscribe from ${subscription.name}; it ends by itself within a day.`));
  if (tunnel?.pid) {
    // Wrangler starts cloudflared as a child of its own, and on Windows
    // stopping a parent leaves its children running.
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(tunnel.pid), "/T", "/F"], { stdio: "ignore" });
    else tunnel.kill("SIGINT");
  }
}
process.once("SIGINT", () => {
  stopping = true;
  console.log("\nStopping...");
  void cleanUp().finally(() => process.exit(0));
});

try {
  if (trigger !== undefined && !["order", "target"].includes(trigger)) throw new TryError("--trigger takes order or target.");
  if (webhook && !base.startsWith("https://")) throw new TryError("--webhook needs the deployed server: the subscription must come from the public Internet too.");
  token = await signIn();
  const { events } = await rpc<{ events: { name: string; description: string }[] }>("events/list");
  console.log(`${base} offers:\n${events.map((e) => `  ${e.name}`).join("\n")}\n`);
  if (webhook) await receiveWebhooks();
  else await pollForever();
} catch (error) {
  if (!stopping) {
    console.error(error instanceof TryError || error instanceof RpcError ? error.message : error);
    await cleanUp();
    process.exit(1);
  }
}
