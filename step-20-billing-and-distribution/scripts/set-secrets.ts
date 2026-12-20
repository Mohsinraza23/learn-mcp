// Gives one deployed environment new random values for two of its secrets,
// BETTER_AUTH_SECRET (Better Auth's signing key) and CONFIRMATION_KEY (seals
// step 16's confirmations).
//
// The other two, STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET, come from Stripe,
// so you paste them yourself (NOTES.md). The config refuses a deploy without
// them, so the FIRST deploy gives them a placeholder, with which payments stay
// off. After that this script never touches them.
//
//   npm run secrets:production -- --dry-run   check everything, change nothing
//   npm run secrets:production                set them
//
// Each value is 32 random bytes made here, used once and forgotten: never
// printed, never written to a file, never in a command line (where other
// programs on the computer could read it). So no other step
// has the same values, and nobody, you included, ever knows
// them. To change one, run this again.
//
// Two cases, because `cf workers secrets update` adds a secret by making a new
// version of a Worker that already exists:
//   - The Worker exists: each value goes to `cf workers secrets update` on its
//     standard input. Note: a new BETTER_AUTH_SECRET signs everyone out.
//   - It doesn't exist yet: its FIRST deploy must carry the secrets (the config
//     refuses a deploy without them). This runs `cf deploy --mode <env>` with
//     --secrets-file secrets.first-deploy.env, a file of names only; the values
//     reach cf as environment variables of that one process.
// cf is always started with Node directly, never through a shell.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENVIRONMENTS } from "../environments.ts";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CF = join(STEP_DIR, "node_modules", "cf", "bin", "cf");
const SECRETS = ["BETTER_AUTH_SECRET", "CONFIRMATION_KEY"] as const;
const FROM_STRIPE = { STRIPE_SECRET_KEY: "not-set-yet", STRIPE_WEBHOOK_SECRET: "not-set-yet" };

class SecretsError extends Error {}

const args = process.argv.slice(2);
const target = args[args.indexOf("--target") + 1];
const dryRun = args.includes("--dry-run");
const values: string[] = [];

// Anything a child program prints passes through here first.
function scrub(text: string): string {
  return values.reduce((out, value) => out.split(value).join("<hidden>"), text).trim();
}

function cf(cfArgs: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const result = spawnSync(process.execPath, [CF, ...cfArgs], {
    cwd: STEP_DIR,
    encoding: "utf8",
    shell: false,
    input: options.input,
    env: options.env ?? process.env,
  });
  const output = scrub(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  if (result.status !== 0) throw new SecretsError(`cf ${cfArgs.slice(0, 3).join(" ")} failed:\n${output}`);
  return output;
}

function newValue(): string {
  const value = randomBytes(32).toString("base64url");
  values.push(value);
  return value;
}

// true, false, or an error if the list is longer than one page and the Worker isn't on it.
function workerExists(name: string): boolean {
  const output = cf(["workers", "list"]);
  if (output.includes(`"name": "${name}"`)) return true;
  const info = /"count":(\d+),"total_count":(\d+)/.exec(output);
  if (!info || info[1] !== info[2]) throw new SecretsError("Couldn't tell from cf workers list whether the Worker exists. Nothing was changed.");
  return false;
}

// After the first deploy: the secrets are listed (names only), and /mcp
// answers an unsigned call with 401. The Worker refuses a BETTER_AUTH_SECRET
// that is missing or under 32 characters (src/auth/config.ts), so an empty
// value would show up here as a 500. CONFIRMATION_KEY is checked the same way
// (src/confirm.ts), the first time a tool asks for a confirmation.
async function checkDeployed(worker: string, origin: string): Promise<void> {
  const listed = cf(["workers", "secrets", "list", "--worker", worker]);
  const missing = [...SECRETS, ...Object.keys(FROM_STRIPE)].filter((name) => !listed.includes(`"${name}"`));
  if (missing.length > 0) throw new SecretsError(`${worker} was deployed, but these secrets aren't listed: ${missing.join(", ")}. Run npm run secrets:${target} again.`);
  const response = await fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (response.status !== 401) {
    throw new SecretsError(`${worker} was deployed, but /mcp answered ${response.status} instead of 401: a secret may be empty. Check the Worker's logs, then run npm run secrets:${target} again.`);
  }
  console.log(`${worker} is deployed: its secrets are set (the two Stripe ones to a placeholder), and /mcp answers 401 without sign-in, as it should.`);
}

try {
  if (target !== "production") {
    throw new SecretsError("Name the environment: --target production");
  }
  const environment = ENVIRONMENTS[target];
  const worker = environment.workerName;

  if (workerExists(worker)) {
    console.log(`${worker} exists: ${dryRun ? "checking" : "replacing"} its secrets with new random values (everyone will have to sign in again).`);
    for (const name of SECRETS) {
      cf(["workers", "secrets", "update", name, "--worker", worker, "--type", "secret_text", ...(dryRun ? ["--dry-run"] : [])], { input: newValue() });
      console.log(`  ${name}: ${dryRun ? "cf accepted the request (dry run, nothing sent)" : "set"}.`);
    }
  } else {
    console.log(`${worker} doesn't exist yet, so its first deploy carries the secrets. ${dryRun ? "Dry run: build and checks only, nothing uploaded." : "Deploying it now."}`);
    // The widgets and skills are built first, as npm run deploy:<env> does.
    for (const script of ["scripts/build-skills.ts", "scripts/build-widgets.ts"]) {
      const built = spawnSync(process.execPath, [join(STEP_DIR, script)], { cwd: STEP_DIR, stdio: "inherit", shell: false });
      if (built.status !== 0) throw new SecretsError(`${script} failed.`);
    }
    const env = { ...process.env, NEW_BETTER_AUTH_SECRET: newValue(), NEW_CONFIRMATION_KEY: newValue(), NEW_STRIPE_SECRET_KEY: FROM_STRIPE.STRIPE_SECRET_KEY, NEW_STRIPE_WEBHOOK_SECRET: FROM_STRIPE.STRIPE_WEBHOOK_SECRET };
    const output = cf(["deploy", "--mode", target, "--secrets-file", "secrets.first-deploy.env", ...(dryRun ? ["--dry-run"] : [])], { env });
    console.log(output.split("\n").filter((line) => /https:\/\/|Uploaded|Deployed|Version|secret|dry/i.test(line)).join("\n"));
    if (dryRun) {
      // cf's dry run does NOT check required secrets or show their values, so
      // it can't prove they arrive: the real run checks that afterwards.
      console.log("Dry run passed (build and config checks only). Run it again without --dry-run to deploy.");
    } else {
      await checkDeployed(worker, environment.origin);
    }
  }
} catch (error) {
  console.error(error instanceof SecretsError ? scrub(error.message) : `Failed: ${error instanceof Error ? error.name : "unknown error"}.`);
  process.exitCode = 1;
} finally {
  values.length = 0;
}
