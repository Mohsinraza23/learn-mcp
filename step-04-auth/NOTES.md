https://learn-mcp-step-04.mr934586.workers.dev/mcp

**Done when:** users sign in from Claude, see only their own notes, members are refused by list_company_members, and step-04-done is pushed.

# Step 04 notes: Auth

The notes server now needs a signed-in user. Better Auth is the OAuth server, with its data in a D1 database, and Claude finds it on its own after the first 401 from `/mcp`.

- **Companies and roles:** every user belongs to a company with a role (owner, admin or member). A new user gets a personal company and is its owner.
- **Per-user notes:** notes are kept per user and per company, under KV keys `org:<orgId>:user:<userId>:note:<noteId>`.
- **Admin tool:** `list_company_members` is for owners and admins only.
- **Where the company and role come from:** the company comes from the verified token. The role is read from the membership table on every request, so a removal or demotion takes effect on the next call.

## Status

- [x] Works in claude.ai: signing in and using my own notes. See [`claude-signin.png`](claude-signin.png) and [`claude.png`](claude.png).
- [x] Each user sees only their own notes, and a member is refused by `list_company_members` (tested; see below).
- [ ] ChatGPT: not tested, because my ChatGPT plan doesn't allow adding a custom MCP server. There is no `chatgpt.png`.

## Run, test and deploy

Run these inside `step-04-auth/`.

```bash
npm install          # once, after cloning or copying the step
npm run dev          # local server at http://localhost:8787/mcp (local KV and D1, secret from .dev.vars)
npm run typecheck    # wrangler types, then tsc for src/ and test/
npm test             # 85 tests in the Workers runtime, on local copies of KV and D1
npm run deploy       # publishes learn-mcp-step-04 to the URL above
```

`npm run dev` needs a `.dev.vars` file. Copy `.dev.vars.example` to `.dev.vars` and put a generated secret in it (see below). `.dev.vars` is git-ignored and never committed.

## The D1 database (sign-in data only)

```bash
npx wrangler d1 create learn-mcp-step-04-auth                        # once; its ID goes in wrangler.jsonc as AUTH_DB
npx auth generate --config scripts/auth-schema.ts --output migrations/0001_better_auth.sql   # Better Auth's tables, from our plugins
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local      # for npm run dev
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote     # for the deployed Worker
```

Run `npx auth generate` again only if the Better Auth plugins change, and save the result as a new migration file.

The notes have their own KV namespace, `learn-mcp-step-04-notes`, made with `npx wrangler kv namespace create learn-mcp-step-04-notes`.

## The secret

`BETTER_AUTH_SECRET` signs sessions and the OAuth flow. The Worker refuses to start if the secret is missing, under 32 characters, or still the example value.

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"   # generate one
npx wrangler secret put BETTER_AUTH_SECRET     # paste it when asked; never commit it
npx wrangler secret list                       # shows the name only, never the value
```

Use a different secret locally (in `.dev.vars`) and in production. `BETTER_AUTH_URL` is not a secret: it is in `wrangler.jsonc` under `vars`.

## How Claude connects

Claude connects with a Client ID Metadata Document (CIMD), using the client ID `https://claude.ai/oauth/mcp-oauth-client-metadata`.

- **The allowlist:** our auth server fetches that document to learn Claude's name and redirect URIs. It only fetches from hosts on its allowlist (`claude.ai` and `chatgpt.com`, in `src/auth/cimd-fetch.ts`), so Claude's host was already on it and nothing changed.
- **The fallback:** Dynamic Client Registration (DCR) stays on, for clients that don't support CIMD.

The flow:

1. Claude calls `/mcp` and gets a 401 pointing to the discovery document.
2. Claude opens our sign-in page.
3. A user who belongs to more than one company chooses one.
4. On the consent page the user allows access, and Claude gets a token for that company.

## Changes I made to Claude's proposals

- **Split `server.ts` before auth:** I split it into tools, resources and prompts files, as a refactor with no behaviour change, before adding any auth code. It was about 530 lines.
- **`ZodLazy is not a constructor` at startup:** the bundle had two copies of Zod, because the MCP SDK imports `zod/v4` and Better Auth imports `zod`. Fixed with a `zod/v4` → `zod` alias in `wrangler.jsonc`.
- **Personal company moved to `postLogin`:** it was first created in a sign-up hook, but Better Auth runs that hook too late, after the sign-in had already moved on, so sign-up failed with "No company is selected". It is now created in the `postLogin` step, before consent.
- **`refreshTokenReuseInterval: 0`:** the default 30-second grace window would let a stolen refresh token be reused, so a used refresh token is refused at once.
- **The security review turned on four protections:**
  - **Rate limiting:** Better Auth enables it only when `NODE_ENV` is "production", which a Worker never sets. It now counts by `cf-connecting-ip`, so `x-forwarded-for` can't be used to dodge it.
  - **A secret check at startup.**
  - **CORS on `/mcp` errors:** so a web-based client can read the 401 challenge. Cookies are never allowed.
  - **A safer consent page:** it shows where the user will be sent back to, and marks self-registered apps as unverified.
  - The review also added tests for redirect URIs, cross-site requests, forged tokens and the CIMD fetcher's redirect and 304 handling.

## Known limits

- **The list-changed notification is not per-user.** When a note is created or deleted, every client listening on that Worker instance is told the resource list changed, not only the owner's. It says nothing about the note itself, and each client still sees only its own notes when it lists them again.
- **Access tokens last an hour** and can't be cancelled before they expire. Because the membership check runs on every request, a removed or demoted user loses access on their next call. A stolen token still works until it expires.
- **No email verification.** Anyone can sign up with any email address. For now that only gives them their own empty personal company.

## Screenshots

- [`claude-signin.png`](claude-signin.png): signing in from Claude.
- [`claude.png`](claude.png): using my own notes in Claude.

## Defence video

https://youtu.be/ucxZrt3jjz4

## Reflection

- What I learned: OAuth is how Claude proves who the user is. The server reads the user and the company only from the verified token, never from tool input, and builds every note key as org:<orgId>:user:<userId>:note:<id>, so one user can never reach another user's notes.
- What was hard and how I got past it: Auth had many moving parts: D1, Better Auth plugins, the ZodLazy error and a personal company that was created too late. The wrangler tail log helped me see the whole sign-in flow step by step, from the first 401 to the token, and the security review showed me that rate limiting was off by default.
- What I will learn next on my own: How to put business data in Postgres on Neon with row-level security (Step 05 and 06), and how single sign-on with a company account works.
