https://learn-mcp-step-02.mr934586.workers.dev/mcp

**Done when:** the four notes tools work from my live step-02 URL, Claude picks the right one for plain-language requests, and step-02-done is pushed.

# Step 02 notes: Tool design

The step 1 server is now a notes toolset: `list_notes`, `get_note`, `create_note` and `delete_note`. The notes are stored in Workers KV, bound as `NOTES`, never in the Worker's memory.

## Status

- [x] Works in Claude: [`claude.png`](claude.png) is saved. Its first prompt names the tool, and it shows my browser tabs and chat list, so I still need to retake it with a plain-language prompt and crop it to the chat.
- [ ] Works in ChatGPT: not tested yet. There is no `chatgpt.png`.

## Run, test and deploy

Run these inside `step-02-tool-design/`.

```bash
npm install          # once, after cloning or copying the step
npm run dev          # local server at http://localhost:8787/mcp (uses a local copy of KV)
npm run typecheck    # wrangler types, then tsc for src/ and test/
npm test             # 24 tests in the Workers runtime, on a local copy of KV
npm run deploy       # publishes learn-mcp-step-02 to the URL above
```

## The KV namespace

I created the namespace once with:

```bash
npx wrangler kv namespace create learn-mcp-step-02-notes
```

Its ID is in `wrangler.jsonc`, under the binding `NOTES`. Wrangler suggested the binding name `learn_mcp_step_02_notes`, but I kept `NOTES`, because that's what the code uses.

## Tool-selection prompts

Each prompt is worded the way a user would say it, without naming a tool. Run them in order, in one new chat, because each one builds on the one before.

| # | Prompt | Should pick | Claude picked | ChatGPT picked |
|---|---|---|---|---|
| 1 | Jot this down so I don't forget: Ali Traders called, order 4471 is running late and they want a callback on Thursday before 11. | `create_note` | No tool. In the chat in `claude.png`, I'd already saved the same note with a prompt that named the tool, so Claude didn't save it again. Still to rerun in a new chat. | Not tested yet |
| 2 | What have I got written down so far? | `list_notes` | Not run yet | Not tested yet |
| 3 | Open the Ali Traders one and read me the whole thing. | `get_note` (perhaps after `list_notes`) | Not run yet | Not tested yet |
| 4 | Make a note that our Karachi rice supplier is putting the 20 kg bags up 8% next month, then show me everything I have about suppliers. | `create_note` with tag `supplier`, then `list_notes` | Not run yet | Not tested yet |
| 5 | Ali Traders is sorted now, get rid of that reminder. | `delete_note` (perhaps after `list_notes`) | Not run yet | Not tested yet |

## Bad design vs good design

[TOOL-DESIGN-COMPARISON.md](TOOL-DESIGN-COMPARISON.md) compares a deliberately bad `save` tool ([`src/bad-create-note.ts`](src/bad-create-note.ts), never registered or deployed) with `create_note`, and explains why the good one gets called correctly more often.

## Changes I made to Claude's proposals

- I named the KV namespace `learn-mcp-step-02-notes`, so it belongs to this step only and my earlier steps keep working while they are graded.
- Where the `build-mcp-server` skill's examples were out of date, I followed the bootcamp rules instead: SDK v2 (`@modelcontextprotocol/server`), not SDK v1 (`@modelcontextprotocol/sdk`); every schema wrapped in `z.object(...)`, not bare shapes; and TypeScript only, no Python.
- I set `compatibility_date` to the UTC date (2026-12-02), not my local date, which was already 3 December, because Wrangler rejects a date ahead of UTC.
- I learned that tool-selection tests must run in a new chat, because earlier context changes the result. In `claude.png`, Claude didn't save "Jot this down…" because the same note was already saved earlier in that chat.

## Reflection

What I learned: The model never reads my code. It picks a tool only from its name, description and schema, so writing a clear description is the real work. Notes must live in KV, not in memory, because Cloudflare runs many copies of my Worker.
 What was hard and how I got past it: Claude did not call my tool at first. The real reason was that I had not added the Step 02 connector at all, and later I tested in the same old chat, so Claude remembered the note and skipped the tool. I learned to check the connector first and to test tool selection in a new chat.
What I will learn next on my own: How to give each user their own notes with sign-in (Step 04), and how to write tool descriptions that win against Claude's built-in memory without using commands like "always".
