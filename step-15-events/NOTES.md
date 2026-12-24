Live `/mcp` URL: https://learn-mcp-step-15.mohsinrazaai90.workers.dev/mcp

# Step 15 notes: Events

**Done when:** creating an order writes `order.created` to the outbox in the same transaction, and the order that takes the month to its target also writes `sales.threshold_reached`, once; a rolled-back order writes neither; a client can poll for events or receive them by signed webhook; a failed send is tried again and never lost; a duplicate is ignored; no company ever receives another company's events; clients without Events can call `list_recent_events`; all the tests pass; each event has been triggered on the deployed server and seen in Claude; and the reflection is added.

## Resources

| Resource | Name |
| --- | --- |
| Cloudflare account | The second free account, shared with step 14 |
| Worker | `learn-mcp-step-15` (deployed 2026-12-13 UTC) |
| Queues, new in this step | `learn-mcp-step-15-sales-events` and `learn-mcp-step-15-sales-events-dlq` |
| Queues from step 12 | `learn-mcp-step-15-order-imports` and `learn-mcp-step-15-order-imports-dlq` |
| Cron trigger, new | Once an hour, at minute 17 |
| Workflow | `learn-mcp-step-15-sales-report`, binding `SALES_REPORT` |
| D1 (sign-in) | `learn-mcp-step-15-auth`, both auth migrations applied |
| KV | `learn-mcp-step-15-settings`, bound as `SETTINGS` |
| Hyperdrive | `learn-mcp-step-15-db` and `learn-mcp-step-15-enterprise-db`, as `stockroom_app`, caching disabled |
| Neon, development and tests | branch `step-08-dev` (tests make their own throwaway databases) |
| Neon, production | branch `step-15`, created from `step-14` |
| Neon migration | `db/migrations/0015_events.sql` (adds two tables), applied to `neondb` and `stockroom_enterprise` on both branches |

This step still uses `wrangler.jsonc` and `npx wrangler`, like my earlier steps. `compatibility_date` is `2026-12-06`, the latest the installed runtime accepts.

## The two events

The code documents them in `src/events/definitions.ts`, and `events/list` sends clients the same schemas.

| Event | Sent when | Data |
| --- | --- | --- |
| `order.created` | `create_order` or `submit_draft` saved a new order | `order_ref`, `customer_name`, `total`, `currency`, `sale_date` |
| `sales.threshold_reached` | An order took the current month's sales (UTC) from below the company's monthly target to the target or above | `month`, `total`, `threshold`, `currency` |

A payload holds just enough to decide what to do next. It has no email address, order lines or IDs of people or companies, because a webhook body leaves the server for good.

The target is the **configurable threshold**. An owner or admin sets it with `set_sales_target`, and any member can read it with `get_sales_target`. It is not the `sales_threshold` from step 7, which is the total that makes a single order large.

## How an event travels

1. The order, its lines and its events are written to Neon in **one transaction**. The events go to the `event_outbox` table.
2. After the commit, the tool puts a small "publish" message on the queue and answers the user. It never waits for a webhook.
3. The queue consumer reads the unpublished events, finds who is subscribed, and queues one "deliver" message for each subscription.
4. Each "deliver" message re-checks the subscriber's membership, then sends one signed POST.

| What goes wrong | What happens |
| --- | --- |
| The order is rolled back | Its events were in the same transaction, so they are gone too |
| The queue is down after the commit | The order still succeeds. The event waits in the outbox, and the hourly cron publishes it |
| The webhook is slow or down | Up to 5 tries, after 30 s, 1, 2 and 4 minutes. The user's tool call finished long before |
| All 5 tries fail | The event is given up on for that subscription. It can still be read with `events/poll` or `list_recent_events` |
| The webhook fails for an hour | The subscription is paused, so a dead address isn't called for ever. A refresh wakes it and sends the events that are waiting |

## How duplicates are avoided

A queue delivers **at least once**, so any message can come twice. Each layer handles that by itself:

- **Writing:** an event has a unique key made from its order number, or its month and target. The same event can't be written twice.
- **Reaching the target:** orders of one company write their events one at a time, so when two orders race, only one of them can be the one that crossed the target.
- **Sending:** the subscriber's Durable Object lets only one message send an event at a time, and remembers what was accepted. A second copy finds "already delivered" and stops.
- **Receiving:** every try carries the same `webhook-id`, the event's own ID. If the receiver accepted an event and my Worker crashed before recording that, the event is sent again and the receiver drops it by that ID. No sender can close this last gap alone.

## Decision 1: where subscriptions live

**Per user, in their `UserState` Durable Object from step 11.**

| | Per user (chosen) | One object per company |
| --- | --- | --- |
| Finding the subscribers | Must ask every current member's object | One place to ask |
| What one object holds | One person's addresses and secrets | Every member's |
| Removing a member | Clear their object, and nobody asks it again | Find their rows among everyone's |
| A busy company | Work is spread over many objects | Every send goes through one object |

The cost is the fan-out: one event in a company of 200 people means 200 small calls, even if only one person is subscribed. That is fine for small distributors, and it happens in the background. What I get for it is that the member list is read from D1 for every event, so a removed person is never even asked. For companies with thousands of members I would change to one object per company.

## Decision 2: where the threshold state lives

**In Neon, not in a Durable Object.**

"Did this order cross the target?" depends on the month's total, which is already in Neon. Keeping the target and the events there too means the order, the total and the event are decided in one transaction. They are all saved, or none is.

A counter in a Durable Object would be a second copy of the total. It can't join the Postgres transaction, so a rolled-back order could leave the counter too high, and a crash between the two could lose the event or send it twice. It would also have to learn about every other change to sales.

The cost is that a company's orders wait for each other for a moment while their events are written.

## Decision 3: poll and webhook, no push

The extension has three ways to deliver. I offer two:

- **Poll** (`events/poll`): the client asks "anything new since this cursor?". It is the simplest, needs no public address and can't lose an event, because the outbox keeps them all.
- **Webhook** (`events/subscribe`): the server sends each event to the client's address, usually within seconds. It is the mode ChatGPT uses.
- **Push** (`events/stream`), **left out:** the client keeps a connection open and events come down it. This server is stateless, so something would have to hold each connection open, probably a Durable Object per client. An idle connection costs money all day, and no client I target uses this mode. Webhook already gives fast delivery.

## Webhook safety

The address comes from the client, so my server must not be tricked into calling something private. `src/events/webhook.ts` does this before **every** send:

- `https` only, port 443 only, no user name or password in the URL, and not this server's own host.
- A host name, never an IP address, and not a local or internal name.
- The name is looked up, and **every** address it has must be public. Private, local, link-local (such as the cloud metadata address) and reserved ranges are refused.
- Redirects are never followed. A redirect counts as a failure.
- 8 seconds at most, and the client is only told a category such as `timeout`, never what the address answered.

Before the first event, the server sends a random challenge to the address and it must send it back. So nobody can point my events at a stranger's site. Every request is signed (HMAC-SHA256, the Standard Webhooks format) with a secret the client chose.

## Example flow: from an event to a chart and a report

Each event in `list_recent_events` carries `next_steps`: ready-made tool calls, built only from the event's date or month, never from a customer's name. The model offers them and the user decides.

1. The admin says: "Set our monthly sales target to 50."
2. A colleague creates an order that takes the month to 54.00.
3. `sales.threshold_reached` is sent to everyone who subscribed. In Claude, the user asks: "Anything new?"
4. Claude calls `list_recent_events` and says the target was reached. The event suggests two steps:
   - `get_sales_summary` by product for that month, which opens the **sales chart widget** (step 9).
   - `generate_sales_report` for that month, which starts the **background report task** (step 14).
5. The user picks one, or both.

`order.created` suggests `list_orders` for that day, which opens the orders table widget. The last block of `test/events.test.ts` runs this flow from the order to the chart and the report.

## Client support (checked 2026-12-13)

| Client | Events support | What I do |
| --- | --- | --- |
| Claude (web, Desktop, Code) | Blank in the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) | `list_recent_events`, and the rest of the server works as before |
| ChatGPT | Webhook only, in Work chats and dots, based on an earlier draft of the extension | The server also advertises `events` where ChatGPT looks for it. Not tested, because my plan doesn't allow custom MCP servers |

So in Claude I have to ask for the events; they don't arrive by themselves.

**What I tested in Claude (2026-12-13, deployed server):**

1. I set the monthly sales target to 50. The month had no sales yet.
2. I created order HS-1010: 3 Desk organizers for Bilal Ahmed, 54.00 in total.
3. I asked "What's new in my company?" Claude called `list_recent_events`, showed `order.created` and `sales.threshold_reached`, and offered a chart of December's sales or a sales report that runs in the background (`claude.png`).

I checked Neon afterwards. It holds exactly one event of each kind, both written at the same moment as the order, and the queue marked both as published 7 seconds later.

Nobody was subscribed to a webhook during this test, so it shows the outbox, the queue and the fallback tool, not a webhook arriving. In the screenshot Claude says "the alert did go out". That means the event was recorded and published, not that a notification was delivered to anyone.

## Trigger each event and confirm it arrived

You need a company with data. Sign up on the deployed server first, then copy the demo data in with `npm run db:seed:step15 -- --org <your organization ID>`.

**With the test client.** `scripts/try-events.ts` signs in through the browser like any MCP client, listens, and prints every event that arrives. Run it in `step-15-events`:

| Command | What it does |
| --- | --- |
| `npm run events:try` | Polls, and waits for orders you create in Claude |
| `npm run events:try -- --trigger order` | Also creates a small order, so `order.created` arrives |
| `npm run events:try -- --trigger target` | Also sets the monthly target just above this month's sales and creates an order, so both events arrive |
| `npm run events:try -- --webhook --trigger target` | The same, received by webhook with the signature checked |

- `--trigger` writes a real order called `TRY-...` to the company you choose, and `target` also changes its monthly target.
- `--webhook` gives my computer a temporary public address with `wrangler tunnel quick-start`, which downloads Cloudflare's `cloudflared` the first time.

**In Claude:**

1. "Set our monthly sales target to 50." (as an owner or admin; pick a number just above this month's sales)
2. "Create an order for bilal.ahmed@example.com: 3 Desk organizers."
3. "What's new in my company?" Claude lists both events and offers the chart and the report.

## Tests

| File | What it covers |
| --- | --- |
| `test/events-webhook.test.ts` (76 tests) | Addresses that must be refused, signatures (checked against the published Standard Webhooks example), redirects, timeouts |
| `test/events.test.ts` (30 tests) | The outbox, a rolled-back order, four orders racing past the target, the four methods, duplicates, retries, pausing, a member removed before delivery, and the whole flow through the real local queue |
| `test/tenancy/events.test.ts` (10 tests) | Two companies, in both directions: webhooks, forged queue messages, polling, cursors, `list_recent_events` and targets |

**Results** (2026-12-13, run file by file against step-08-dev): all 38 Worker test files pass (626 tests), and the 21 widget tests pass. No file needed a second run for a dropped connection. The cross-tenant events test failed once while I was writing it, because it counted events an earlier test had left in the outbox. I fixed the test, and no event had crossed companies.

**Trigger script:** checked against a local server with a throwaway account: both events arrived by polling. Its webhook receiver was checked on its own with signed, wrongly signed, old and duplicate requests. `--webhook` through a real tunnel has not been tried yet.

## Changes I made, and why

- **`submit_draft` and the order form send `order.created` too,** not only `create_order`. All of them create an order, so a subscriber would expect it.
- **Bulk imports send no `order.created`.** An import of 500 rows would be 500 notifications. Their orders still count towards the target.
- **One new migration that only adds tables:** `event_outbox` and `company_sales_targets`. The Worker's database role can mark an event as published, but it can't change or delete one.
- **`remove_member` ends the person's subscriptions** at once.
- **`global_fetch_strictly_public`** is on, so a webhook to a Cloudflare address gets no shortcut inside my own account.
- **Existing tests updated** for the two new tables (18 → 20) and the three new tools.

## Known limits

- **ChatGPT skipped:** my ChatGPT plan does not allow custom MCP servers, so step 15 was not tested there and there is no `chatgpt.png`.
- **Step 15 runs in my second free Cloudflare account,** because the first one hit the free plan's limit of 10 D1 databases. Accounts from earlier steps don't exist here, so signing in to step 15 needs a new sign-up.
- **Push is not offered.** A client can poll or use a webhook, but can't keep a connection open for events (see Decision 3).
- **A name could change between the check and the send.** My Worker looks the name up and then sends, and Cloudflare looks it up again for the send. An attacker could change it in that moment. Workers can't connect to an address I already checked and keep normal https, so this small gap stays.
- **Signing secrets are stored as they are** in the user's Durable Object. The server needs them to sign. Step 16 is the place to look at encrypting them.
- **The outbox is never cleaned up.** It is also the history behind `list_recent_events`. A real client would want old events deleted after an agreed time.
- **Setting a target the month has already passed sends no event,** because no order crossed it. The tool says so.
- **An event can wait up to an hour** if its queue message was lost, until the next cron run.
- **A person who is demoted still gets events,** because every member may see orders.
- **No webhook has been received from the deployed server yet.** Webhooks are covered by the automated tests, with a simulated network.

## Screenshots

- `claude.png`: Claude answering "What's new in my company?" with both events, and offering the chart or the report.
- No `chatgpt.png` (see Known limits).

## Defence video

https://drive.google.com/file/d/1ms6O0KlUGHTthxPfHr2jXutC9-X7Ha25/view?usp=sharing

## Reflection
1. What I learned: events let the server tell clients about business changes; the transactional outbox saves each event with its order, so a rolled-back order never announces itself and a lost send is retried.
2. What was hard: delivering only to the right company and only once. I got past it by carrying the tenant envelope, re-checking membership before each send and giving every event a fixed ID.
3. What I will learn next: security hardening for MCP servers (step 16), and finishing my defence videos.