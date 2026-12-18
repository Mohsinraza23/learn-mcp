// Step 18's three environments, and everything that differs between them.
//
//   dev         your computer only (npm run dev, npm test). Local D1, KV, queues
//               and Workflow; Neon's step-08-dev branch through .env. Never
//               deployed: there is no deploy script for it.
//   staging     learn-mcp-step-18-staging, on Neon project learn-mcp-2, branch
//               step-18-staging (made from the project's root branch, "production"). Where every release is tested first.
//   production  learn-mcp-step-18, on learn-mcp-2, branch step-18-production.
//
// cloudflare.config.ts builds the Worker's config from this file, the scripts
// in scripts/ read the database IDs and branch names from it, and the tests
// check it. So a name can't differ between the deployed Worker and the code
// that checks it.
//
// Nothing here is secret: IDs name resources but grant nothing. Connection
// strings and passwords stay in the git-ignored .env and in Hyperdrive.
//
// Every environment has its OWN sign-in database, settings namespace,
// Hyperdrive configs, queues, Workflow and rate-limit counters: a mistake in
// staging can't reach production's users or data.

export type EnvironmentName = "dev" | "staging" | "production";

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
	// npm run neon:ids -- --target <staging|production>. Dev isn't pinned: it
	// only has to be OUTSIDE staging's and production's project.
	neon: { projectId: string; branchId: string } | null;
	databaseUrlVariable: "DEV_DATABASE_URL" | "STAGING_DATABASE_URL" | "PRODUCTION_DATABASE_URL";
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
	// The hourly sweep that re-sends events whose queue message was lost. Only
	// production: the free plan allows 5 cron triggers per account, steps 15 to
	// 17 use 3, and staging can be swept by hand (NOTES.md).
	sweepCron: string | null;
};

// Made-up IDs that exist in no Cloudflare account. In dev and tests the local
// runtime keeps its own copies under these names, and the two Hyperdrive
// bindings use the .env connection strings instead.
const LOCAL_ONLY = {
	d1: "00000000-0000-4000-8000-000000000018",
	kv: "00000000000000000000000000000018",
	hyperdrive: "00000000000000000000000000000018",
	enterpriseHyperdrive: "00000000000000000000000000000019",
} as const;

export const ENVIRONMENTS: Record<EnvironmentName, Environment> = {
	dev: {
		name: "dev",
		workerName: "learn-mcp-step-18-dev",
		origin: "http://localhost:8787",
		neonBranch: "step-08-dev",
		neon: null,
		databaseUrlVariable: "DEV_DATABASE_URL",
		authDb: { name: "learn-mcp-step-18-dev-auth", id: LOCAL_ONLY.d1 },
		settingsKvId: LOCAL_ONLY.kv,
		hyperdriveId: LOCAL_ONLY.hyperdrive,
		enterpriseHyperdriveId: LOCAL_ONLY.enterpriseHyperdrive,
		queuePrefix: "learn-mcp-step-18-dev",
		workflowName: "learn-mcp-step-18-dev-sales-report",
		rateLimitNamespaces: { mcp: "1821", search: "1822" },
		sweepCron: null,
	},
	staging: {
		name: "staging",
		workerName: "learn-mcp-step-18-staging",
		origin: "https://learn-mcp-step-18-staging.mohsinrazaai90.workers.dev",
		neonBranch: "step-18-staging",
		neon: { projectId: "bold-wave-94186334", branchId: "br-withered-glade-bi8x7buz" },
		databaseUrlVariable: "STAGING_DATABASE_URL",
		authDb: { name: "learn-mcp-step-18-staging-auth", id: "26470f04-6469-4535-b339-0010a750cc44" },
		settingsKvId: "3a61fa3b01e34fb68d4ff7cdced688cf",
		hyperdriveId: "652ae81ad331464db66689a97400b403",
		enterpriseHyperdriveId: "c68beac7b5f1481683382eeb294b1e78",
		queuePrefix: "learn-mcp-step-18-staging",
		workflowName: "learn-mcp-step-18-staging-sales-report",
		rateLimitNamespaces: { mcp: "1811", search: "1812" },
		sweepCron: null,
	},
	production: {
		name: "production",
		workerName: "learn-mcp-step-18",
		origin: "https://learn-mcp-step-18.mohsinrazaai90.workers.dev",
		neonBranch: "step-18-production",
		neon: { projectId: "bold-wave-94186334", branchId: "br-twilight-grass-bic6jsx1" },
		databaseUrlVariable: "PRODUCTION_DATABASE_URL",
		authDb: { name: "learn-mcp-step-18-auth", id: "dfa2bccc-3dc8-49c9-9165-778918a686df" },
		settingsKvId: "ce1acf53abcc48a5ae2d47a719c493b8",
		hyperdriveId: "75957a29b8874c4f94ffa138e4f007af",
		enterpriseHyperdriveId: "78afb77301764f5d9d9371620a1177b8",
		queuePrefix: "learn-mcp-step-18",
		workflowName: "learn-mcp-step-18-sales-report",
		rateLimitNamespaces: { mcp: "1801", search: "1802" },
		sweepCron: "17 * * * *",
	},
};

// The four queues each environment consumes. src/index.ts picks the consumer by
// the end of the name, so these endings must not change.
export const QUEUE_SUFFIXES = ["-order-imports", "-order-imports-dlq", "-sales-events", "-sales-events-dlq"] as const;

export function queueName(environment: Environment, suffix: (typeof QUEUE_SUFFIXES)[number]): string {
	return `${environment.queuePrefix}${suffix}`;
}

// The cf mode to environment. Vite uses "development" for cf dev and the Vitest
// plugin "test"; other cf commands leave the mode unset. Staging and
// production must be named with --mode, so nothing reaches them by default...
// except that cf build and cf deploy default to "production", which is why
// production's npm scripts are the only ones that use it.
export function environmentForMode(mode: string | undefined): Environment {
	switch (mode) {
		case undefined:
		case "development":
		case "test":
			return ENVIRONMENTS.dev;
		case "staging":
			return ENVIRONMENTS.staging;
		case "production":
			return ENVIRONMENTS.production;
		default:
			throw new Error(`Unknown mode "${mode}". Use --mode staging or --mode production (dev needs no mode).`);
	}
}
