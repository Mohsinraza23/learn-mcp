import { bindings, defineConfig, exports } from "cf/config";
import { type Environment, environmentForMode } from "./environments.ts";

// The Worker's whole Cloudflare setup, read by the Cloudflare CLI (cf dev,
// cf build, cf deploy, cf workers types) and by the tests
// (@cloudflare/vitest-plugin, `config: true`).
//
// One config, three environments, chosen by cf's --mode (environments.ts):
//   npm run dev                       dev, on your computer
//   npm run deploy:staging            --mode staging
//   npm run deploy:production         --mode production
// Everything that differs between them lives in environments.ts.
//
// The clean base (step 21, instruction 3): step 20's queues, cron trigger,
// KV namespace, Workers AI, enterprise Hyperdrive, Stripe secrets, usage
// Durable Object and report Workflow are gone with the extras that used them
// (NOTES.md, section 6). Step 21 adds the purchase-order approval Workflow.
export default defineConfig(({ mode }) => {
	const environment = environmentForMode(mode);
	const ids = cloudIds(environment);
	return {
		// The second Cloudflare account, because the first is at the free plan's
		// limit of 10 D1 databases. This line and the CLOUDFLARE_API_TOKEN in this
		// folder's git-ignored .env (a token for this account only) send every cf
		// command run HERE to that account. A command with the wrong sign-in is
		// refused for this accountId instead of quietly changing the old account.
		// An account ID is not a secret.
		accountId: "3f9792725e3d023fc40a7d7e94cc3f5b",
		worker: {
			name: environment.workerName,
			entrypoint: "src/index.ts",
			// No nodejs_compat flag: Node.js compatibility is on by default from 2026-08-04.
			// 2026-12-06, not the step's UTC creation date (2026-12-21): the test runtime
			// (@cloudflare/vitest-plugin 1.10.2, workerd 1.20261129.1) refuses any date
			// after 2026-12-06. Move it forward when the test plugin is upgraded.
			compatibilityDate: "2026-12-06",
			// Every fetch() goes out as an ordinary request on the public Internet,
			// even to an address in our own account.
			compatibilityFlags: ["global_fetch_strictly_public"],
			// Publish at environment.origin, a workers.dev address. Dev is never deployed.
			workersDev: environment.name !== "dev",
			// No preview URLs. Each one would run this Worker with the same secrets and
			// database at a second public address, outside BETTER_AUTH_URL.
			previewUrls: false,
			// Workers Logs and traces (step 17). Every request is kept: the traffic is
			// small, and a lost failure is the one you need.
			observability: {
				enabled: true,
				logs: {
					enabled: true,
					headSamplingRate: 1,
					// Cloudflare's own line per request holds its URL, headers and the
					// caller's address. Our lines say what happened without them.
					invocationLogs: false,
				},
				traces: {
					enabled: true,
					headSamplingRate: 1,
				},
			},
			// No triggers: no cron (the account's 5 are used) and no queues.
			env: {
				// The Worker's own origin, which Better Auth uses as its issuer and to
				// build the /mcp resource URL. Not a secret. .dev.vars sets the same
				// http://localhost:8787 for npm run dev.
				BETTER_AUTH_URL: bindings.text(environment.origin),
				// Secrets: declared here so a deploy is refused while one is missing, never
				// given a value here. Locally from .dev.vars; deployed with
				// `npx cf workers secrets update <NAME> --worker <worker name>`, run by you
				// in your own terminal, with a different value in each environment.
				BETTER_AUTH_SECRET: bindings.secret(),
				CONFIRMATION_KEY: bindings.secret(),
				// Better Auth keeps users, sessions, companies and OAuth clients in D1,
				// and nothing else. Each environment has its own database. Its
				// migrations live in ./migrations (Neon's are in db/migrations).
				AUTH_DB: bindings.d1({ name: environment.authDb.name, id: ids.authDbId }),
				// Business data in Neon, reached only through Hyperdrive (caching OFF),
				// which signs in as this environment's least-privilege connector role.
				// Locally (npm run dev, npm test) the runtime connects straight to the
				// dev database with CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
				// from the git-ignored .env, so dev's ID is a local-only placeholder.
				HYPERDRIVE: bindings.hyperdrive({ id: ids.hyperdriveId }),
				// Requests per person (step 16, src/rate-limit.ts), keyed
				// org:<orgId>:user:<userId>. Must match REQUEST_LIMIT;
				// test/limits.test.ts checks it, so keep it on one line.
				MCP_LIMITER: bindings.rateLimit({ namespace: environment.rateLimitNamespace, simple: { limit: 120, period: 60 } }),
				// Per-user state (step 11): the UserState Durable Object in
				// src/user-state.ts, named org:<orgId>:user:<userId> from the verified
				// token, never from tool input: rate limits, used confirmations and the
				// purchase-order draft. Its type: worker-env.ts.
				USER_STATE: bindings.durableObject({
					worker: environment.workerName,
					exportName: "UserState",
				}),
				// Purchase-order approval (step 21, extra 2): submit_po_draft starts one
				// run per order, with the order's ID as its instance ID; the decision,
				// delivery and cancel tools send it events.
				PO_APPROVAL: bindings.workflow({
					name: environment.workflowName,
					worker: environment.workerName,
					exportName: "PurchaseApprovalWorkflow",
				}),
			},
			exports: {
				// SQLite storage, the only kind the free plan allows. Never change the
				// storage of a class that has been deployed: its data lives there.
				UserState: exports.durableObject({ storage: "sqlite" }),
				// The PurchaseApprovalWorkflow class. The engine saves each finished step,
				// so a run survives crashes and redeploys. cf creates it on deploy.
				PurchaseApprovalWorkflow: exports.workflow({ name: environment.workflowName }),
			},
		},
	};
});

// The Cloudflare IDs for an environment. Staging and production refuse to
// build, run or deploy until their D1 database and Hyperdrive config exist and
// their IDs are in environments.ts: without an ID, cf would create a new
// resource on deploy, or the Worker would fail later.
function cloudIds(environment: Environment): { authDbId: string; hyperdriveId: string } {
	const { authDb, hyperdrive } = environment;
	if (authDb.id && hyperdrive.id) return { authDbId: authDb.id, hyperdriveId: hyperdrive.id };
	const missing = [
		authDb.id ? null : `authDb.id (the D1 sign-in database ${authDb.name})`,
		hyperdrive.id ? null : `hyperdrive.id (the Hyperdrive config ${hyperdrive.name})`,
	].filter((item) => item !== null);
	throw new Error(`The ${environment.name} environment isn't set up yet. Missing in environments.ts: ${missing.join("; ")}.`);
}
