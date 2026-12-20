# Distribution: listing Stockroom in Claude's and ChatGPT's directories

Nothing has been submitted. This is the prepared material and an honest list of what is still missing. Checked on 2026-12-20 against [Claude's submission guide](https://claude.com/docs/connectors/building/submission), the [directory checklist](../.claude/skills/build-mcp-app/references/directory-checklist.md) in the `build-mcp-app` skill, and OpenAI's plugin submission guide and app guidelines.

## Still missing before I could submit

| # | What | Claude | ChatGPT | Who |
| --- | --- | --- | --- | --- |
| 1 | A privacy policy and terms at public addresses. The drafts below need real contact details and a legal check | needed | needed | me |
| 2 | A support contact: an address somebody reads | needed | needed | me |
| 3 | A public documentation page | needed | helpful | me |
| 4 | A reviewer account with data in it (plan below) | needed | needed | me |
| 5 | Screenshots (list below) | 3 to 5 | yes | me |
| 6 | A domain of my own. `workers.dev` works for testing, but ChatGPT verifies the domain | better | needed | me |
| 7 | A paid Claude plan to open the submission portal, and a verified developer identity at OpenAI | needed | needed | me |
| 8 | A second Worker with `listing: "chatgpt"` (below) | no | needed | Claude can prepare it |
| 9 | Email verification by sending a message. Today anyone can sign up with an address they don't own | better | better | a later step |
| 10 | Widget checks on a phone: height, touch targets and contrast have not been measured | needed | needed | me, then fixes |
| 11 | Live payments. Stripe is in test mode and the code refuses a live key on purpose | to charge | not through the listing | a decision, not this step |

## Checklist

| Requirement | State |
| --- | --- |
| Remote server over HTTPS with Streamable HTTP | Done: `/mcp` |
| OAuth sign-in, with client registration or metadata documents | Done: Better Auth, both ways |
| Every tool has a title and read-only, destructive, idempotent and open-world hints | Done: `test/tools.test.ts` checks each one |
| Only tools that reach outside say so | Done: `upgrade_plan` alone (it makes a payment page at Stripe) |
| Tool names of 64 characters or fewer | Done |
| Reading and writing are separate tools | Done |
| Errors say what to do next | Done |
| No card details in the chat, and no tool that moves money | Done: paying happens on Stripe's page, opened by the person |
| Widgets load nothing from outside, and follow the light or dark theme | Done |
| Widget links use the standard `openLink` | Done: the plan widget's one link |
| Link addresses to declare as allowed | `https://learn-mcp-step-20.mohsinrazaai90.workers.dev` only. Not Stripe's: it isn't mine |
| Widgets at most 500 px tall, touch targets 44 points, AA contrast | **Not measured** |
| Request and usage limits | Done: per user and minute, and per company and month |
| A company's data never reaches another | Done: `test/tenancy` and `test/billing.test.ts` |
| Privacy policy, terms, documentation and support pages | **Drafts only** |

## The ChatGPT listing

A listed app there may not show plans, promote an upgrade or link to a payment (OpenAI's app guidelines, 5.1). One setting in [environments.ts](environments.ts) covers it:

| | `listing: "direct"` (today) | `listing: "chatgpt"` |
| --- | --- | --- |
| Monthly limits | counted and enforced | **the same** |
| `get_my_plan` and its widget | offered | not offered |
| `upgrade_plan` | offered | not offered |
| The limit message | names the plan, links to `/plans` | says the monthly limit is reached and when it starts again. No plan, price or link |
| Plans page and Stripe's webhook | on | on, but nothing in the chat mentions them |

- The setting is for a whole Worker, because the server must not guess which app is calling. So the listing would be a **second Worker** with its own name, sharing the databases. Claude's directory and people who add the URL themselves keep this one.
- `test/billing.test.ts` checks that the message and the tool list hold no plan, price or link.
- ChatGPT used as a private custom server isn't a listing, so `direct` is right for my own testing.

## Listing text (draft)

- **Name:** Stockroom
- **In one line:** Ask about your company's sales, add orders and build reports, in plain words.
- **Category:** business, sales
- **Description:** Stockroom connects your company's sales data to your assistant. Ask how a month went and see key figures, charts and order tables. Add an order, import a file, build a yearly report for an admin to approve, or look up your own sales policy with its source. Each person sees only the company they connected to, and anything that can't be undone asks first.
- **Try:** "How did July go?", "Show me this year's sales month by month", "What are our five biggest orders?", "How much of our plan have we used?" (not in the ChatGPT listing)

## Reviewer test account

1. Make a new company called "Review Trading" from a new email address used for nothing else. I create it and type the password myself.
2. Copy the Harbor demo data and policies into it, with the commands in [NOTES.md](NOTES.md). All names in it are invented.
3. Put it on the Team plan with Stripe's test card, so the reviewer doesn't meet a limit. Then make a second company, "Review Free", on the Free plan, to show what a limit looks like.
4. Give the reviewer the owner's sign-in through the directory's own form only, never in this repo, with the prompts above and these: "Start the 2026 sales report" (watch it ask first), "Add an order of 2 staplers for Aisha Khan" (type the order number to confirm).
5. No two-step sign-in or email code is needed. Say so in the form.
6. After the review: remove the accounts and cancel the test subscription.

## Screenshots needed

PNG, at least 1,000 px wide, cropped to the app's answer with no prompt in the picture. The prompt goes in the form beside it.

| # | Shows | Prompt | Claude | ChatGPT listing |
| --- | --- | --- | --- | --- |
| 1 | Key figures | How did July go? | yes | yes |
| 2 | Monthly chart | Show me this year's sales month by month | yes | yes |
| 3 | Orders table | Show me Aisha's orders | yes | yes |
| 4 | Report status | Is the report ready yet? | yes | yes |
| 5 | Plan and usage | How much of our plan have we used? | yes | **no** |

These are separate from `claude.png` and `chatgpt.png`, which are this step's evidence.

## Privacy policy (draft, not legal advice)

**Who we are.** Stockroom, [company name and address]. Questions: [support address].

**What we collect and why**

| What | Why | Where |
| --- | --- | --- |
| Name, email and a scrambled password | to sign you in | Cloudflare D1 |
| Your company, its members and their roles | to decide what you may see | Cloudflare D1 |
| Sales, customers, products and policies your company adds | to answer your questions | Neon Postgres |
| How much of each monthly limit your company used | to apply your plan | Cloudflare Durable Objects |
| Plan, and Stripe's IDs for your customer, subscription and payment page | to know what you paid for | Neon Postgres |
| A record of actions: who, which tool, when, the outcome. Not what was asked or answered | security, and your own admins can read it | Neon Postgres |
| Short technical logs with IDs, no names and no contents | to find faults | Cloudflare |

We never receive your card details: Stripe does. We don't receive your conversation, only what your assistant sends to a tool.

**Who gets it.** Cloudflare (hosting, and the AI model that turns policy text and searches into numbers), Neon (database) and Stripe (payments). Your assistant's provider receives the answers you ask for. We don't sell data, use it for advertising or train models on it.

**How long.** Technical logs: 7 days. Everything else: until your company asks for it to be deleted. [Set a period for the record of actions and for closed companies: none exists yet.]

**Your choices.** Untick permissions when you connect, disconnect in your assistant at any time, and ask us for a copy, a correction or deletion at [support address]. [Deletion is done by hand today. Say how long it takes.]

**Changes.** We will post them here with the date. Last changed: [date].

## Terms (draft, not legal advice)

1. **The service.** Stockroom answers questions about your company's sales data and adds what you tell it to, through an AI assistant. The assistant can be wrong: check important figures.
2. **Your account.** Keep your sign-in to yourself. Your company's owners and admins decide who is a member.
3. **Your data.** It stays yours. You confirm that you may give it to us, and you let us use it only to run the service.
4. **Fair use.** Don't try to reach other companies' data, get round the limits or disturb the service.
5. **Plans and payment.** Paid plans are monthly, through Stripe, and renew until cancelled. Cancel on the plans page: the plan lasts until the end of the period you paid for. Work still queued when a plan ends is stopped. [Refunds: decide.]
6. **Limits.** Each plan has monthly limits that start again on the 1st (UTC). When one is reached, the tools that count towards it stop until then, or until you upgrade.
7. **Ending.** You can stop at any time. We may suspend an account that breaks these terms.
8. **Responsibility.** [Warranty, liability and governing law: a lawyer writes these.]
