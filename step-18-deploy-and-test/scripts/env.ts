// Reads a Neon connection string from step-17-testing-and-observability/.env, for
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

// The first two sign in as the owner role. The third signs in as the
// stockroom_app connector role on step-08-dev, as Hyperdrive does in production.
export type DatabaseUrlName =
  | "DEV_DATABASE_URL"
  | "STEP15_DATABASE_URL"
  | "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

// The other branches this .env names. STEP15_DATABASE_URL must not point at any
// of them: step 14 is live on the step-14 branch and steps 10 to 13 on the
// step-10 branch (STEP11 to STEP13 all hold its string), and a migration, seed
// or password reset meant for steps 15 to 17 would change it under them.
//
// STEP14_DATABASE_HOST is only step 14's host name, with no user or password:
// enough to recognise the branch, and no use for connecting to it. Pasting step
// 14's string again is the easiest mistake to make here, so without this line
// nothing runs on STEP15_DATABASE_URL at all.
const OTHER_BRANCHES = ["STEP14_DATABASE_HOST", "STEP13_DATABASE_URL", "STEP12_DATABASE_URL", "STEP11_DATABASE_URL", "DEV_DATABASE_URL"] as const;

let loaded = false;

// Returns the named connection string, or throws an error that says how to set
// it. Never prints the value: it holds a password.
export function readDatabaseUrl(name: DatabaseUrlName): URL {
  if (!loaded && existsSync(ENV_FILE)) {
    process.loadEnvFile(ENV_FILE);
    loaded = true;
  }
  const value = process.env[name]?.trim();
  const howToFix = `Open step-17-testing-and-observability/.env (copy .env.example if it doesn't exist) and paste the connection string after ${name}=. See the comments in .env.example for which branch and which kind of string.`;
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
  if (name === "STEP15_DATABASE_URL") {
    if (!hostOf(process.env.STEP14_DATABASE_HOST)) {
      throw new MigrationError(
        "STEP14_DATABASE_HOST is missing from step-17-testing-and-observability/.env, so this can't check that STEP15_DATABASE_URL isn't step 14's branch, and nothing was run. Add the host name of the step-14 branch (the part between @ and the next / in its connection string).",
      );
    }
    const same = OTHER_BRANCHES.find((other) => hostOf(process.env[other]) === url.hostname);
    if (same) {
      throw new MigrationError(
        `STEP15_DATABASE_URL points at the same Neon branch as ${same}, not at step-15, so nothing was run. In the Neon console choose the branch step-15, the owner role and the database neondb, turn Connection pooling off, and paste that string after STEP15_DATABASE_URL= in step-17-testing-and-observability/.env. Then save the file.`,
      );
    }
  }
  return url;
}

// A Neon host names one branch's compute, so equal hosts mean the same branch.
// Takes a connection string, or a host name on its own (STEP14_DATABASE_HOST).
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
      `${name} is not set yet. Open step-17-testing-and-observability/.env and paste it after ${name}= (the account ID from the Cloudflare dashboard, or the Workers AI API token). Or run with --test-embedder to embed without Workers AI.`,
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
