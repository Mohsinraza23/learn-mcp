// The smoke test to run right after each deploy (step 20 has no CI workflow).
// It needs no account and no secret: it checks what anyone on the Internet sees.
//
//   node scripts/smoke.ts --target production
//
// It checks that the Worker answers, that /mcp refuses a call without a token
// (401, pointing at its own metadata), and that the metadata names THIS
// environment's address, so it can't be serving another
// step's configuration. A broken release fails here in seconds.
import { ENVIRONMENTS } from "../environments.ts";

const args = process.argv.slice(2);
const target = args[args.indexOf("--target") + 1];

// A new version can take a few seconds to reach every data centre.
const ATTEMPTS = 6;
const WAIT_MS = 5_000;
let webhookReady = false;

async function check(origin: string): Promise<string[]> {
  const problems: string[] = [];
  const mcp = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  if (mcp.status !== 401) problems.push(`POST /mcp without a token answered ${mcp.status}, not 401`);
  const challenge = mcp.headers.get("www-authenticate") ?? "";
  if (!challenge.includes(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`)) {
    problems.push("the 401 doesn't point at this Worker's own resource metadata");
  }
  const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource`);
  if (!metadata.ok) {
    problems.push(`the resource metadata answered ${metadata.status}`);
  } else {
    const body = (await metadata.json()) as { resource?: unknown; authorization_servers?: unknown };
    if (body.resource !== `${origin}/mcp`) problems.push(`the metadata names ${String(body.resource)} as the resource`);
    if (!Array.isArray(body.authorization_servers) || body.authorization_servers[0] !== `${origin}/api/auth`) {
      problems.push("the metadata names another authorization server");
    }
  }
  // Step 20: the plans page answers, and the webhook refuses an event nobody
  // signed (503 until its signing secret is set).
  const plans = await fetch(`${origin}/plans`);
  if (!plans.ok) problems.push(`the plans page answered ${plans.status}`);
  const unsigned = await fetch(`${origin}/stripe/webhook`, { method: "POST", body: "{}" });
  if (unsigned.status !== 400 && unsigned.status !== 503) problems.push(`an unsigned Stripe event was answered ${unsigned.status}, not 400`);
  webhookReady = unsigned.status === 400;
  return problems;
}

if (target !== "production") {
  console.error("Name the environment: --target production");
  process.exitCode = 1;
} else {
  const { origin, workerName } = ENVIRONMENTS[target];
  let problems: string[] = [];
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      problems = await check(origin);
    } catch (error) {
      problems = [`couldn't reach ${origin}: ${error instanceof Error ? error.message : String(error)}`];
    }
    if (problems.length === 0) break;
    if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
  }
  if (problems.length > 0) {
    console.error(`Smoke test FAILED for ${workerName}: ${problems.join("; ")}.`);
    process.exitCode = 1;
  } else {
    console.log(`Smoke test passed for ${workerName}: /mcp refuses unsigned calls with 401, and the metadata names ${origin}. Stripe's webhook ${webhookReady ? "refuses unsigned events" : "has no signing secret yet, so payments are off"}.`);
  }
}
