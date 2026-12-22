// Stockroom Inventory's three environments, and everything that differs
// between them (NOTES.md, section 7).
//
//   dev         your computer only (npm run dev, npm test). Local D1 and
//               Durable Objects; the inventory_dev database on Neon's existing
//               step-08-dev branch (first project) through .env, and the tests'
//               throwaway databases beside it. Never deployed.
//   staging     learn-mcp-step-21-staging. Every release goes here first.
//   production  learn-mcp-step-21. Deployed only after staging passes.
//
// All three live in the second Cloudflare account. Each environment has its
// own Neon branch (staging and production are new branches in learn-mcp-2),
// and so its own compute, owner password and stockroom_app password, plus its
// own sign-in database and Hyperdrive config. A staging credential can never
// open production, and scripts/env.ts refuses two owner strings that reach the
// same branch. On each branch the data is in a fresh database, inventory, so
// none of the sales tables or migration history copied from the parent branch
// is ever read.
//
// No KV, Queues, cron, enterprise database, Workers AI or Stripe: the extras
// that would need them were left out (NOTES.md, section 6).
//
// cloudflare.config.ts builds the Worker's config from this file, the scripts
// in scripts/ read the database IDs and branch names from it, and the tests
// check it. So a name can't differ between the deployed Worker and the code
// that checks it.
//
// Nothing here is secret: IDs name resources but grant nothing. Connection
// strings and passwords stay in the git-ignored .env and in Hyperdrive.

export type EnvironmentName = "dev" | "staging" | "production";

export type Environment = {
	name: EnvironmentName;
	workerName: string;
	// The Worker's public origin (BETTER_AUTH_URL). For dev, .dev.vars sets the
	// same value, http://localhost:8787.
	origin: string;
	// The Neon branch, and the database on it that holds this product's data.
	// The scripts point the .env owner string at this database
	// (withDatabase in scripts/env.ts).
	neonBranch: string;
	neonDatabase: string;
	// The Neon project and branch IDs this environment's .env string must reach
	// (not secret: they name, they don't grant). scripts/neon-branch.ts checks
	// them right after connecting, so a string pasted under the wrong name stops
	// the script before it changes anything. null until pinned with
	// npm run neon:ids -- --target <staging|production>. Dev isn't pinned.
	neon: { projectId: string; branchId: string } | null;
	// The .env name of this environment's OWNER connection string, for the
	// migration and seed scripts. The Worker itself uses Hyperdrive.
	databaseUrlVariable: "DEV_DATABASE_URL" | "STAGING_DATABASE_URL" | "PRODUCTION_DATABASE_URL";
	// Cloudflare IDs, filled in as each resource is created. null means "not
	// created yet", and the config refuses to build or deploy this environment
	// until it is. Dev's are made up (LOCAL_ONLY): they only name its local
	// copies, and Cloudflare would refuse them if dev were ever deployed.
	authDb: { name: string; id: string | null };
	hyperdrive: { name: string; id: string | null };
	// Rate-limit namespace: limiters that share one share their counts.
	rateLimitNamespace: string;
	// The purchase-order approval Workflow (src/inventory/approval.ts). Workflow
	// names are per account, so each environment has its own.
	workflowName: string;
};

// Made-up IDs that exist in no Cloudflare account. In dev and tests the local
// runtime keeps its own copies under these names, and the Hyperdrive binding
// uses the .env connection string instead.
const LOCAL_ONLY = {
	d1: "00000000-0000-4000-8000-000000000021",
	hyperdrive: "00000000000000000000000000000021",
} as const;

export const ENVIRONMENTS: Record<EnvironmentName, Environment> = {
	dev: {
		name: "dev",
		workerName: "learn-mcp-step-21-dev",
		origin: "http://localhost:8787",
		neonBranch: "step-08-dev",
		neonDatabase: "inventory_dev",
		neon: null,
		databaseUrlVariable: "DEV_DATABASE_URL",
		authDb: { name: "learn-mcp-step-21-dev-auth", id: LOCAL_ONLY.d1 },
		hyperdrive: { name: "learn-mcp-step-21-dev-db", id: LOCAL_ONLY.hyperdrive },
		rateLimitNamespace: "2121",
		workflowName: "learn-mcp-step-21-dev-po-approval",
	},
	staging: {
		name: "staging",
		workerName: "learn-mcp-step-21-staging",
		origin: "https://learn-mcp-step-21-staging.mohsinrazaai90.workers.dev",
		neonBranch: "step-21-staging",
		neonDatabase: "inventory",
		neon: { projectId: "bold-wave-94186334", branchId: "br-restless-brook-bic9swi8" },
		databaseUrlVariable: "STAGING_DATABASE_URL",
		authDb: { name: "learn-mcp-step-21-staging-auth", id: "da1dcc97-96f9-4da6-9587-6949f45ad032" },
		hyperdrive: { name: "learn-mcp-step-21-staging-db", id: "1bb2ca07bf35405bb6080f7885276c7e" },
		rateLimitNamespace: "2111",
		workflowName: "learn-mcp-step-21-staging-po-approval",
	},
	production: {
		name: "production",
		workerName: "learn-mcp-step-21",
		origin: "https://learn-mcp-step-21.mohsinrazaai90.workers.dev",
		neonBranch: "step-21-production",
		neonDatabase: "inventory",
		neon: { projectId: "bold-wave-94186334", branchId: "br-blue-boat-bih1nnhc" },
		databaseUrlVariable: "PRODUCTION_DATABASE_URL",
		authDb: { name: "learn-mcp-step-21-auth", id: "5ebd14f0-9248-48d0-8970-b8127ffea90b" },
		hyperdrive: { name: "learn-mcp-step-21-db", id: "925476bfc17f4343a95358b6ac9e6adb" },
		rateLimitNamespace: "2101",
		workflowName: "learn-mcp-step-21-po-approval",
	},
};

// The cf mode to environment. Vite uses "development" for cf dev and the Vitest
// plugin "test"; other cf commands leave the mode unset. cf build and cf deploy
// are always given --mode staging or --mode production by the npm scripts.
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
