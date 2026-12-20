// Step 20's two environments, and everything that differs between them.
//
//   dev         your computer only (npm run dev, npm test). Local D1, KV, queues
//               and Workflow; Neon's step-08-dev branch through .env. Never
//               deployed: there is no deploy script for it.
//   production  learn-mcp-step-20, the only deployed environment (no staging).
//
// SHARED WITH STEP 18: production uses step 18 production's Neon branch
// (step-18-production, project learn-mcp-2) and its two Hyperdrive configs, as
// step 19 does, because the account is close to the free
// plan's 10 configs. So a migration here may only ADD tables, and the
// stockroom_app password must not be reset for step 20: step 18 uses it too.
// Step 20's companies come from its own D1, so their org_ids are new, and
// forced row-level security keeps their rows apart from step 18's.
//
// cloudflare.config.ts builds the Worker's config from this file, the scripts
// in scripts/ read the database IDs and branch names from it, and the tests
// check it. So a name can't differ between the deployed Worker and the code
// that checks it.
//
// Nothing here is secret: IDs name resources but grant nothing. Connection
// strings and passwords stay in the git-ignored .env and in Hyperdrive.
//
// Everything else is step 20's own: sign-in database, settings namespace,
// queues, Workflow, rate-limit counters and secrets.

export type EnvironmentName = "dev" | "production";

export type Environment = {
	name: EnvironmentName;
	workerName: string;
	// The Worker's public origin (BETTER_AUTH_URL). For dev, .dev.vars sets the
	// same value, http://localhost:8787.
	origin: string;
	// The Neon branch, and the .env name of its OWNER connection string (for the
	// migration and seed scripts; the Worker itself uses Hyperdrive).
	neonBranch: string;
	// The Neon project and branch IDs this environment's .env string must reach
	// (not secret: they name, they don't grant). scripts/neon-branch.ts checks
	// them right after connecting, so a string pasted under the wrong name stops
	// the script before it changes anything. null until pinned with
	// npm run neon:ids -- --target production. Dev isn't pinned: it
	// only has to be OUTSIDE production's project.
	neon: { projectId: string; branchId: string } | null;
	databaseUrlVariable: "DEV_DATABASE_URL" | "PRODUCTION_DATABASE_URL";
	// Cloudflare IDs, filled in as each resource is created by hand. null means
	// "not created yet", and the config refuses to build or deploy this
	// environment until it is. Dev's are made up (LOCAL_ONLY): they only name its
	// local copies, and Cloudflare would refuse them if dev were ever deployed.
	authDb: { name: string; id: string | null };
	settingsKvId: string | null;
	hyperdriveId: string | null;
	enterpriseHyperdriveId: string | null;
	// Queue and Workflow names are per account, so each environment has its own.
	// A queue has one consumer: shared names would let one environment take the
	// other's messages.
	queuePrefix: string;
	workflowName: string;
	// Rate-limit namespaces: limiters that share one share their counts.
	rateLimitNamespaces: { mcp: string; search: string };
	// The hourly sweep that re-sends events whose queue message was lost. It takes
	// the last of the account's 5 free cron triggers (4 were in use). null turns it
	// off: such an event then waits until its company's next one.
	sweepCron: string | null;
	// How this server is offered (DISTRIBUTION.md). "chatgpt" is for a Worker
	// listed in ChatGPT's directory, where an app may not show plans, promote an
	// upgrade or link to a payment: the limits stay; get_my_plan, upgrade_plan and
	// every link go. "direct" is everything else, Claude's directory included.
	listing: "direct" | "chatgpt";
};

// Made-up IDs that exist in no Cloudflare account. In dev and tests the local
// runtime keeps its own copies under these names, and the two Hyperdrive
// bindings use the .env connection strings instead.
const LOCAL_ONLY = {
	d1: "00000000-0000-4000-8000-000000000020",
	kv: "00000000000000000000000000000020",
	hyperdrive: "00000000000000000000000000000020",
	enterpriseHyperdrive: "00000000000000000000000000000021",
} as const;

export const ENVIRONMENTS: Record<EnvironmentName, Environment> = {
	dev: {
		name: "dev",
		workerName: "learn-mcp-step-20-dev",
		origin: "http://localhost:8787",
		neonBranch: "step-08-dev",
		neon: null,
		databaseUrlVariable: "DEV_DATABASE_URL",
		authDb: { name: "learn-mcp-step-20-dev-auth", id: LOCAL_ONLY.d1 },
		settingsKvId: LOCAL_ONLY.kv,
		hyperdriveId: LOCAL_ONLY.hyperdrive,
		enterpriseHyperdriveId: LOCAL_ONLY.enterpriseHyperdrive,
		queuePrefix: "learn-mcp-step-20-dev",
		workflowName: "learn-mcp-step-20-dev-sales-report",
		rateLimitNamespaces: { mcp: "2021", search: "2022" },
		sweepCron: null,
		listing: "direct",
	},
	production: {
		name: "production",
		workerName: "learn-mcp-step-20",
		origin: "https://learn-mcp-step-20.mohsinrazaai90.workers.dev",
		neonBranch: "step-18-production",
		neon: { projectId: "bold-wave-94186334", branchId: "br-twilight-grass-bic6jsx1" },
		databaseUrlVariable: "PRODUCTION_DATABASE_URL",
		authDb: { name: "learn-mcp-step-20-auth", id: "ec11e191-6747-41ff-bc9e-308e6a8bd357" },
		settingsKvId: "92e225ae5a774893af85a7244e69fe97",
		// Step 18 production's two configs, shared (see the top of this file).
		hyperdriveId: "75957a29b8874c4f94ffa138e4f007af",
		enterpriseHyperdriveId: "78afb77301764f5d9d9371620a1177b8",
		queuePrefix: "learn-mcp-step-20",
		workflowName: "learn-mcp-step-20-sales-report",
		rateLimitNamespaces: { mcp: "2001", search: "2002" },
		sweepCron: "37 * * * *",
		listing: "direct",
	},
};

// The four queues each environment consumes. src/index.ts picks the consumer by
// the end of the name, so these endings must not change.
export const QUEUE_SUFFIXES = ["-order-imports", "-order-imports-dlq", "-sales-events", "-sales-events-dlq"] as const;

export function queueName(environment: Environment, suffix: (typeof QUEUE_SUFFIXES)[number]): string {
	return `${environment.queuePrefix}${suffix}`;
}

// The cf mode to environment. Vite uses "development" for cf dev and the Vitest
// plugin "test"; other cf commands leave the mode unset. cf build and cf deploy
// default to "production", the only environment that is deployed.
export function environmentForMode(mode: string | undefined): Environment {
	switch (mode) {
		case undefined:
		case "development":
		case "test":
			return ENVIRONMENTS.dev;
		case "production":
			return ENVIRONMENTS.production;
		default:
			throw new Error(`Unknown mode "${mode}". Use --mode production (dev needs no mode).`);
	}
}
