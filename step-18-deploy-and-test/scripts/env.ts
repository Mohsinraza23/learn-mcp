// Reads a Neon connection string from step-18-deploy-and-test/.env, for
// the scripts and the test setup that run in Node. .env is git-ignored, and
// .env.example shows what goes in it. The deployed Worker never reads this
// file: it reaches Neon through its Hyperdrive binding. Locally, the Cloudflare
// CLI's local runtime reads CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from
// here for npm run dev.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MigrationError } from "./migrator.ts";

const ENV_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");

// The first three sign in as the owner role, each on its own branch:
// step-08-dev (first Neon project) and step-18-staging and step-18-production
// (project learn-mcp-2). The last signs in as the stockroom_app connector role
// on step-08-dev, as Hyperdrive does when deployed.
export type DatabaseUrlName =
  | "DEV_DATABASE_URL"
  | "STAGING_DATABASE_URL"
  | "PRODUCTION_DATABASE_URL"
  | "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

// The three owner strings must reach three different branches. Equal hosts mean
// the same branch, so a string pasted twice is refused here, before connecting;
// scripts/neon-branch.ts then checks the project and branch IDs themselves.
const OWNER_STRINGS = ["DEV_DATABASE_URL", "STAGING_DATABASE_URL", "PRODUCTION_DATABASE_URL"] as const;

let loaded = false;

// Returns the named connection string, or throws an error that says how to set
// it. Never prints the value: it holds a password.
export function readDatabaseUrl(name: DatabaseUrlName): URL {
  if (!loaded && existsSync(ENV_FILE)) {
    process.loadEnvFile(ENV_FILE);
    loaded = true;
  }
  const value = process.env[name]?.trim();
  const howToFix = `Open step-18-deploy-and-test/.env (copy .env.example if it doesn't exist) and paste the connection string after ${name}=. See the comments in .env.example for which branch and which kind of string.`;
  if (!value || value.includes("<") || value.includes("replace-with")) {
    throw new MigrationError(`${name} is not set yet. ${howToFix}`);
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MigrationError(`${name} is not a valid connection string. ${howToFix}`);
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new MigrationError(`${name} must start with postgresql://. ${howToFix}`);
  }
  // Migrations and the test setup hold a lock, or create and drop databases,
  // for the whole run. Neon's pooler hands each statement to whichever server
  // connection is free, which breaks both, so they need the direct string.
  if (url.hostname.includes("-pooler")) {
    throw new MigrationError(
      `${name} is a pooled connection string (its host contains -pooler). Use the direct one: in the Neon console's Connect dialog, turn Connection pooling off and copy the string again.`,
    );
  }
  const same = OWNER_STRINGS.find((other) => other !== name && hostOf(process.env[other]) === url.hostname);
  if (same && (OWNER_STRINGS as readonly string[]).includes(name)) {
    throw new MigrationError(`${name} and ${same} in .env reach the same Neon branch, so nothing was run. Each needs its own branch's owner string. ${howToFix}`);
  }
  return url;
}

// A Neon host names one branch's compute, so equal hosts mean the same branch.
function hostOf(value: string | undefined): string | null {
  const text = value?.trim();
  if (!text || text.includes("<")) return null;
  try {
    return new URL(text.includes("://") ? text : `postgresql://${text}`).hostname.replace("-pooler", "");
  } catch {
    return null;
  }
}

// Workers AI settings for `npm run embed`, from the same git-ignored .env.
// Named WORKERS_AI_* on purpose: the Cloudflare CLI reads CLOUDFLARE_API_TOKEN
// (the deploy token for the account steps 14 to 18 use). This one may only run
// Workers AI, in whichever account it was made. Never printed.
export type WorkersAiSettingName = "WORKERS_AI_ACCOUNT_ID" | "WORKERS_AI_API_TOKEN";

export function readWorkersAiSetting(name: WorkersAiSettingName): string {
  if (!loaded && existsSync(ENV_FILE)) {
    process.loadEnvFile(ENV_FILE);
    loaded = true;
  }
  const value = process.env[name]?.trim();
  if (!value || value.includes("<")) {
    throw new MigrationError(
      `${name} is not set yet. Open step-18-deploy-and-test/.env and paste it after ${name}= (the account ID from the Cloudflare dashboard, or the Workers AI API token). Or run with --test-embedder to embed without Workers AI.`,
    );
  }
  return value;
}

// Where a connection string points, without its password, for log lines.
export function describeTarget(url: URL): string {
  return `database "${decodeURIComponent(url.pathname.slice(1))}" on ${url.hostname}`;
}

// The same connection string (same branch, role and password), pointing at
// another database on that branch: the test databases, and the dedicated
// tenant databases on the free plan.
export function withDatabase(url: URL, database: string): string {
  const copy = new URL(url);
  copy.pathname = `/${database}`;
  return copy.toString();
}
