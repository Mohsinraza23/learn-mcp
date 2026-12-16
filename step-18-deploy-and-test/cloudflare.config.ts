import { bindings, defineConfig, exports, triggers } from "cf/config";

// The Worker's whole Cloudflare setup, read by the Cloudflare CLI (cf dev,
// cf build, cf deploy, cf workers types) and by the tests
// (@cloudflare/vitest-plugin, `config: true`). It replaces step 17's
// wrangler.jsonc: `cf migrate` wrote the first draft, and every setting and
// comment was then checked by hand against the old file (NOTES.md).
//
// Step 18's names. The D1, KV and Hyperdrive IDs below are STILL STEP 17's:
// the next change gives step 18 its own resources and dev, staging and
// production modes. Don't deploy before then: this Worker would sign people
// in to step 17's database.
export default defineConfig({
	// Steps 14 to 18 live in a SECOND Cloudflare account, because the account
	// that holds steps 4 to 13 is at the free plan's limit of 10 D1 databases. This
	// line and the CLOUDFLARE_API_TOKEN in this folder's git-ignored .env (a
	// token for this account only) are what send every cf command run HERE to
	// the new account. A command with the wrong sign-in is refused for this
	// accountId instead of quietly changing the old account. An account ID is not
	// a secret.
	accountId: "3f9792725e3d023fc40a7d7e94cc3f5b",
	worker: {
		name: "learn-mcp-step-18",
		entrypoint: "src/index.ts",
		// No nodejs_compat flag: Node.js compatibility is on by default from 2026-08-04.
		// 2026-12-06, not the step's UTC creation date (2026-12-16): the test runtime
		// (@cloudflare/vitest-plugin 1.10.2, workerd 1.20261129.1) refuses any date
		// after 2026-12-06 ("the newest date supported by this server binary"), and
		// cf dev and cf build use workerd 1.20261208.1. Move it forward when the
		// test plugin is upgraded.
		compatibilityDate: "2026-12-06",
		// Every fetch() goes out as an ordinary request on the public Internet, even
		// to an address in our own Cloudflare account (step 15). Webhooks go to
		// addresses clients choose, so none may get a shortcut to one of our origins.
		compatibilityFlags: ["global_fetch_strictly_public"],
		// Publish at https://learn-mcp-step-18.mohsinrazaai90.workers.dev
		workersDev: true,
		// No preview URLs. Each one would run this Worker with the same secrets and
		// database at a second public address, outside BETTER_AUTH_URL.
		previewUrls: false,
		// No `assets`: this Worker serves no website. Its only pages are the
		// sign-in pages in src/auth/pages.ts, and the widgets are built into the
		// Worker itself (scripts/build-widgets.ts), not served from dist/.
		//
		// Workers Logs and traces (step 17, OBSERVABILITY.md). Every request is kept:
		// the traffic is small, and a lost failure is the one you need. Lower the
		// sampling rates when a busy client makes the stored events cost money.
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
				// Cloudflare's own line per request holds its URL, headers and the caller's
				// address. Our lines say what happened without them, and the trace still
				// shows every request's status and duration.
				invocationLogs: false,
			},
			traces: {
				enabled: true,
				headSamplingRate: 1,
			},
		},
		triggers: [
			// Once an hour, publish events whose queue message was lost (scheduled() in
			// src/index.ts). Not more often: each run wakes Neon, and a free Neon
			// database should sleep when no one is using it.
			triggers.scheduled({ schedule: "17 * * * *" }),
			// Background imports (step 12): this Worker is the CONSUMER of both import
			// queues; queue() in src/index.ts hands the batches to src/imports/.
			// The step number in the names matters: a queue has one consumer, so if a
			// later step copied this config unchanged, its Worker would take this
			// step's messages.
			triggers.queue({
				name: "learn-mcp-step-18-order-imports",
				// Up to 5 messages (5 x 50 = 250 CSV rows) per call of queue(). Each
				// message is one Neon transaction, so a bigger batch would only make
				// one invocation longer, not save round trips.
				maxBatchSize: 5,
				// ...or whatever has arrived after 5 seconds, so a small import
				// doesn't wait for a full batch.
				maxBatchTimeout: 5,
				// A message that hits a passing error (Neon asleep, a timeout) is
				// retried up to 3 times. Bad rows are NOT errors: they are recorded
				// as failed and the message is acked, so they never use a retry.
				maxRetries: 3,
				// Wait 30 s before a retry unless the consumer asks for its own delay
				// (it backs off 30 s, 60 s, 120 s), giving Neon time to wake up.
				retryDelay: 30,
				// After the last retry the message moves here instead of being
				// deleted, and the consumer below marks its rows failed.
				deadLetterQueue: "learn-mcp-step-18-order-imports-dlq",
				// At most 2 consumer invocations at once. The docs suggest leaving
				// this unset, but each invocation opens Neon connections through
				// Hyperdrive, and a free Neon compute is small: a big import should
				// not crowd out the chat's own tool calls.
				maxConcurrency: 2,
			}),
			// The dead-letter queue's own consumer. Without one, its messages
			// would sit for 4 days (24 hours on the free plan) and be deleted,
			// and their import would never finish.
			triggers.queue({
				name: "learn-mcp-step-18-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
			}),
			// Events (step 15): "this company's outbox has something new", and one
			// message per webhook to send.
			triggers.queue({
				name: "learn-mcp-step-18-sales-events",
				maxBatchSize: 10,
				// A short wait: an event is worth most when it is fresh.
				maxBatchTimeout: 1,
				// Five tries in all (MAX_SEND_ATTEMPTS in src/events/publisher.ts must
				// match), after 30 s, 1, 2 and 4 minutes.
				maxRetries: 4,
				retryDelay: 30,
				deadLetterQueue: "learn-mcp-step-18-sales-events-dlq",
				maxConcurrency: 2,
			}),
			// Only logs: the events themselves are safe in the outbox.
			triggers.queue({
				name: "learn-mcp-step-18-sales-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
			}),
		],
		env: {
			// The deployed Worker's own origin, which Better Auth uses as its issuer and
			// to build the /mcp resource URL. Not a secret. .dev.vars overrides it with
			// http://localhost:8787 for npm run dev.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-18.mohsinrazaai90.workers.dev"),
			// Secrets: declared here so a deploy is refused while one is missing, never
			// given a value here. Locally from .dev.vars; deployed with
			// `npx cf workers secrets update <NAME>`, run by you in your own terminal.
			// Better Auth's signing key secret, and the key that seals step 16's
			// confirmations (src/confirm.ts). Each key has one job.
			BETTER_AUTH_SECRET: bindings.secret(),
			CONFIRMATION_KEY: bindings.secret(),
			// Better Auth keeps users, sessions, companies and OAuth clients in D1, and
			// nothing else. Each step has its own database: a second Worker with its own
			// BETTER_AUTH_SECRET can't sign tokens with another's keys, and the same
			// company would have the same org_id, and so the same rows, in both steps.
			// Its migrations live in ./migrations (D1 only; Neon's are in db/migrations).
			// cf has no setting for that folder, so the auth:migrate scripts pass it:
			//   npx cf d1 migrations apply <database-id> --dir migrations --local
			// (cf writes to the REMOTE database unless you add --local.)
			// STILL STEP 17'S DATABASE until step 18 gets its own (see the top).
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-17-auth",
				id: "1c92ad0e-d99e-44ed-9647-b614ec42c7c1",
			}),
			// Business data lives in Neon Postgres, and the Worker reaches it only
			// through Hyperdrive, which keeps warm, pooled connections to the database
			// near the Worker. It holds no connection string of its own.
			//
			// Deployed: through a Hyperdrive config that signs in as the least-privilege
			// role stockroom_app (migration 0005), with query caching OFF (see NOTES.md,
			// "What pooling changes").
			//
			// Locally (npm run dev, npm test): no Hyperdrive. The local runtime connects
			// straight to the step-08-dev branch with the string in the git-ignored
			// .env, under CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE.
			// Never put a dev.connectionString here: it would hold a password.
			//
			// SHARED WITH STEPS 15 AND 16 until step 18 gets its own (see step 17's
			// NOTES.md): companies come from this step's own D1, so their org_ids are
			// new and row-level security keeps their rows apart.
			HYPERDRIVE: bindings.hyperdrive({ id: "19cccb38d43e40c48ce0a912cab99538" }),
			// The enterprise tier's own database (TENANCY.md, section 2;
			// src/tenant-databases.ts): a second database, stockroom_enterprise, on the
			// same branch, with its own Hyperdrive config, also caching OFF and also as
			// stockroom_app. Locally from
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_ENTERPRISE in .env.
			TENANT_DB_ENTERPRISE: bindings.hyperdrive({ id: "7f1330f210c448f393291336b7f9e2ca" }),
			// A cache of each company's settings (src/settings.ts), in front of the
			// company_settings table in Neon, which stays the source of truth. Every key
			// is built with tenantKey(), so it starts with org:<orgId>:. npm run dev and
			// npm test use a local copy, never this one.
			// STILL STEP 17'S NAMESPACE until step 18 gets its own (see the top).
			SETTINGS: bindings.kv({ id: "e78e700ff8e14e9bba8e3ac0bfbd934f" }),
			// Workers AI, for embeddings: env.AI.run("@cf/baai/bge-m3", { text: [...] })
			// in src/embeddings.ts. No key or secret: the binding is the permission.
			// Always remote, even in `npm run dev` (it runs on Cloudflare and counts
			// against the free daily allowance). `npm test` turns remote bindings off
			// and uses the test embedder instead (vitest.config.ts).
			AI: bindings.ai({}),
			// Requests per person (step 16, src/rate-limit.ts), counted by Cloudflare in
			// each data centre. The keys are org:<orgId>:user:<userId>. A namespace is
			// any number that is unique in the account: limiters that share one share
			// their counts, so it carries the step number. The limits must match
			// REQUEST_LIMIT and SEARCH_LIMIT; test/limits.test.ts checks that, so keep
			// each limiter on one line.
			MCP_LIMITER: bindings.rateLimit({ namespace: "1801", simple: { limit: 120, period: 60 } }),
			// The two search tools, which spend Workers AI on every call.
			SEARCH_LIMITER: bindings.rateLimit({ namespace: "1802", simple: { limit: 30, period: 60 } }),
			// The PRODUCER side of the two queues (steps 12 and 15):
			// bulk_import_orders sends batches of up to 50 CSV rows, and events are
			// sent through EVENT_QUEUE. Their consumers are under `triggers` above.
			IMPORT_QUEUE: bindings.queue({ name: "learn-mcp-step-18-order-imports" }),
			EVENT_QUEUE: bindings.queue({ name: "learn-mcp-step-18-sales-events" }),
			// Per-user state (step 11): the UserState Durable Object class in
			// src/user-state.ts, exported from src/index.ts. One object per signed-in
			// user in one company, named org:<orgId>:user:<userId> from the verified
			// token, never from tool input. It holds the user's draft order and their
			// write rate limit. The /mcp handler itself stays stateless.
			// (cf migrate suggests ctx.exports.UserState instead of this binding; we
			// keep the binding, so src/ doesn't change.)
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-18",
				exportName: "UserState",
			}),
			// Durable jobs (step 13): start_sales_report creates a run through
			// env.SALES_REPORT with the report_id as its instance ID; approve_report
			// sends it the approval event. generate_sales_report (step 14) starts the
			// same Workflow as an MCP task, whose task ID is that instance ID.
			SALES_REPORT: bindings.workflow({
				name: "learn-mcp-step-18-sales-report",
				worker: "learn-mcp-step-18",
				exportName: "SalesReportWorkflow",
			}),
		},
		exports: {
			// Replaces wrangler.jsonc's `migrations` list ("v1", new_sqlite_classes):
			// UserState is a Durable Object class kept in SQLite storage, the only kind
			// the free plan allows. Never change the storage of a class that has been
			// deployed: its data lives there.
			UserState: exports.durableObject({ storage: "sqlite" }),
			// The SalesReportWorkflow class in src/reports/workflow.ts. The engine saves
			// each finished step's result, so a run survives crashes and redeploys.
			// The name is per account, like a queue's: it carries the step number.
			// cf creates it on deploy; there is nothing to create beforehand.
			SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-18-sales-report" }),
		},
	},
});
