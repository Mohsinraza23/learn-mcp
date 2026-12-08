// Reads a Neon connection string from step-08-semantic-search-pgvector/.env, for
// the scripts and the test setup that run in Node. .env is git-ignored, and
// .env.example shows what goes in it. The deployed Worker never reads this
// file: it reaches Neon through its Hyperdrive binding. Locally, Wrangler
// itself reads CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from
// here for npm run dev.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MigrationError } from "./migrator.ts";

const ENV_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");

// The first two sign in as the owner role. The third signs in as the
// stockroom_app connector role on step-08-dev, as Hyperdrive does in production.
export type DatabaseUrlName =
  | "DEV_DATABASE_URL"
  | "STEP08_DATABASE_URL"
  | "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

let loaded = false;

// Returns the named connection string, or throws an error that says how to set
// it. Never prints the value: it holds a password.
export function readDatabaseUrl(name: DatabaseUrlName): URL {
  if (!loaded && existsSync(ENV_FILE)) {
    process.loadEnvFile(ENV_FILE);
    loaded = true;
  }
  const value = process.env[name]?.trim();
  const howToFix = `Open step-08-semantic-search-pgvector/.env (copy .env.example if it doesn't exist) and paste the connection string after ${name}=. See the comments in .env.example for which branch and which kind of string.`;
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
  return url;
}

// Workers AI settings for `npm run embed`, from the same git-ignored .env.
// Named WORKERS_AI_* on purpose: Wrangler reads CLOUDFLARE_API_TOKEN and
// CLOUDFLARE_ACCOUNT_ID from the environment and .env, and would use such a
// token for deploys too. This token may only run Workers AI. Never printed.
export type WorkersAiSettingName = "WORKERS_AI_ACCOUNT_ID" | "WORKERS_AI_API_TOKEN";

export function readWorkersAiSetting(name: WorkersAiSettingName): string {
  if (!loaded && existsSync(ENV_FILE)) {
    process.loadEnvFile(ENV_FILE);
    loaded = true;
  }
  const value = process.env[name]?.trim();
  if (!value || value.includes("<")) {
    throw new MigrationError(
      `${name} is not set yet. Open step-08-semantic-search-pgvector/.env and paste it after ${name}= (the account ID from the Cloudflare dashboard, or the Workers AI API token). Or run with --test-embedder to embed without Workers AI.`,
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
