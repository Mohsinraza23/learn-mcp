Live MCP URL: https://learn-mcp-step-01.mr934586.workers.dev/mcp
Done when: greet and get_time work in Claude from my live /mcp URL, and step-01-done is pushed.

# Step 01 notes

A minimal, authless remote MCP server on Cloudflare Workers. It serves `/mcp` over Streamable HTTP with two read-only tools:

- `greet`: takes a required `name` (1 to 100 characters) and returns a friendly greeting.
- `get_time`: takes an optional IANA `timezone` (default `UTC`) and returns the current time there.

## How it works

- `src/index.ts` creates the handler once, with `createMcpHandler` from `agents/mcp/server`.
- `src/server.ts` has the factory, which builds a new `McpServer` and registers the tools for every request. No request data is kept in module scope.
- It answers 2026-07-28 clients and older (2025-11-25) clients, both without sessions.

## Install

From `step-01-hello-world/`, with Node.js 24:

```bash
npm install
```

If `npm run dev` later says `@cloudflare/workerd-windows-64` could not be found, the large runtime download didn't finish. Run `npm install --fetch-timeout=540000` to fix it.

## Run locally

```bash
npm run dev
```

The server runs at `http://127.0.0.1:8787/mcp`. To try it in MCP Inspector, run this in a second terminal:

```bash
npx -y @modelcontextprotocol/inspector@2.17.0 --web --server-url http://127.0.0.1:8787/mcp --transport http --protocol-era modern
```

Open the link Inspector prints. It contains an access token, so don't share it. Keep `--protocol-era modern`, because Inspector uses the older protocol by default.

## Test

```bash
npm test
npm run typecheck
```

- `npm test` runs Vitest inside the Workers runtime, with the same `wrangler.jsonc` as the server. It sends 20 concurrent `greet` calls on each protocol and checks that every response has its own name.
- `npm run typecheck` regenerates the Worker types, then checks the server and the tests.

## Deploy

```bash
npx wrangler login
npm run deploy
```

This deploys the Worker `learn-mcp-step-01` to the Cloudflare account you're logged in to, at `https://learn-mcp-step-01.<your-subdomain>.workers.dev/mcp`. The account needs a `workers.dev` subdomain first (Workers & Pages in the dashboard). The URL is public, so anyone with it can call the tools.

## Connect a client

Add the live URL above as a custom connector with no authentication:

- claude.ai and Claude Desktop: Customize, Connectors, Add custom connector, "No sign in".
- ChatGPT: Plugins, Add custom MCP server, "No authentication".

Test prompt: `Use the greet tool from the Learn MCP Step 01 connector to greet Ayesha. Tell me the exact text the tool returned.`

## Things to know

- `compatibility_date` is `2026-12-01`, because Wrangler rejects a date that is still in the future in UTC.
- There are no secrets in this step, so it has no `.dev.vars` or `.dev.vars.example`.
- `npm audit` reports a high-severity `ws` warning from Wrangler's local tools. `npm audit fix --force` would downgrade Wrangler to v3, so leave it.
- The test sends `Host: localhost`, because the handler checks it and the in-process test call doesn't add one.
- The test catches request data kept in module scope on both protocols. It catches a shared `McpServer` only on the older protocol, so module scope still needs a code review.

## Client test results

- [x] claude.ai or Claude Desktop calls `greet` (screenshot: `claude.png`). Tested in claude.ai: the `greet` tool returned "Hello, Ayesha! Nice to meet you." The screenshot is saved as `claude.png`.
- [ ] ChatGPT calls `greet` (screenshot: `chatgpt.png`). Pending: not tested yet in ChatGPT; chatgpt.png will be added when it works.

## Changes I made to Claude's proposals

- Kept compatibility_date at 2026-12-01 because of the UTC date mismatch (it was still December 1 in UTC).
- Refused npm audit fix --force, because it would downgrade Wrangler to v3.
- Chose the maintained @cloudflare/vitest-plugin instead of the deprecated @cloudflare/vitest-pool-workers.
- Fixed the test by sending a Host header, instead of loosening the server's Host checks.
- Approved redeploying after the review so the live server matches the tagged code.

## Reflection

1. What I learned: how a remote MCP server on Cloudflare Workers exposes tools to Claude.
2. What was hard: the compatibility date and test setup; I read the errors and fixed them one by one.
3. What I will learn next: designing good tools (step 2).
