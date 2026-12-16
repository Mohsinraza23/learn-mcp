// Creates one Hyperdrive config from a git-ignored request file, and prints
// only its new ID. You run it in your own terminal, because the file holds a
// database password while you use it (docs/cloudflare-cli-with-your-agent.md).
//
//   npm run hyperdrive:create -- hyperdrive-staging-main.json --dry-run   check, create nothing
//   npm run hyperdrive:create -- hyperdrive-staging-main.json             create it
//
// Why a script: Windows PowerShell 5.1 strips the double quotes from an
// argument it passes to a program, and npx runs cf through cmd.exe, which reads
// characters such as & | ^ % in a password as commands. Here cf is started with
// Node directly, no shell in between, and the body is one argument.
//
// The password is never printed: not in a check, not in an error, not in cf's
// output. JSON.parse's own error messages quote the text near the mistake, so
// they are never shown either; only the line and column are.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CF = join(STEP_DIR, "node_modules", "cf", "bin", "cf");
const PLACEHOLDER = "PASTE-PASSWORD-HERE";

// Every problem found, by field name only.
class RequestError extends Error {}

type Request = {
  name: string;
  origin: { scheme: string; host: string; port: number; database: string; user: string; password: string };
  caching: { disabled: true };
};

function lineAndColumn(text: string, position: number): string {
  const before = text.slice(0, position).split("\n");
  return `line ${before.length}, column ${(before.at(-1)?.length ?? 0) + 1}`;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    // Only the position is taken from the message, never its text.
    const position = /position (\d+)/.exec(error instanceof Error ? error.message : "")?.[1];
    const where = position === undefined ? "" : ` near ${lineAndColumn(text, Number(position))}`;
    throw new RequestError(`The file is not valid JSON${where}. Check the quotes and commas there; a password goes between two plain " quotes.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function check(value: unknown, dryRun: boolean): Request {
  if (!isRecord(value) || !isRecord(value.origin) || !isRecord(value.caching)) {
    throw new RequestError('The file must have "name", "origin" and "caching".');
  }
  const { name, origin, caching } = value;
  const problems: string[] = [];
  if (typeof name !== "string" || !/^learn-mcp-step-18-[a-z0-9-]+$/.test(name)) problems.push('"name" must start with learn-mcp-step-18-');
  if (origin.scheme !== "postgres") problems.push('"origin.scheme" must be "postgres"');
  if (typeof origin.host !== "string" || !/^[a-z0-9.-]+\.neon\.tech$/.test(origin.host)) problems.push('"origin.host" must be a Neon host');
  else if (origin.host.includes("-pooler")) problems.push('"origin.host" is the pooled host: use the direct one (Hyperdrive pools)');
  if (origin.port !== 5432) problems.push('"origin.port" must be 5432');
  if (typeof origin.database !== "string" || origin.database.length === 0) problems.push('"origin.database" is missing');
  if (origin.user !== "stockroom_app") problems.push('"origin.user" must be stockroom_app, the least-privilege connector role');
  if (typeof origin.password !== "string" || origin.password.length === 0) problems.push('"origin.password" is missing');
  else if (origin.password === PLACEHOLDER && !dryRun) problems.push(`"origin.password" is still ${PLACEHOLDER}`);
  if (caching.disabled !== true) problems.push('"caching.disabled" must be true (query caching off)');
  const extra = Object.keys(value).filter((key) => !["name", "origin", "caching"].includes(key));
  if (extra.length > 0) problems.push(`unexpected field(s): ${extra.join(", ")}`);
  if (problems.length > 0) throw new RequestError(`The request isn't right: ${problems.join("; ")}.`);
  return value as Request;
}

// Anything cf prints goes through this before it is shown.
function scrub(text: string, password: string): string {
  let out = text;
  if (password.length > 0) out = out.split(password).join("<hidden>");
  return out.replace(/postgres(ql)?:\/\/\S+/gi, "<connection string hidden>");
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const file = args.find((arg) => !arg.startsWith("--"));
let password = "";

try {
  if (!file || !/^hyperdrive[a-z0-9-]*\.json$/.test(basename(file))) {
    throw new RequestError("Name the request file: npm run hyperdrive:create -- hyperdrive-<environment>-<main|enterprise>.json [--dry-run]");
  }
  // Read as UTF-8 and drop a byte-order mark, which some editors add and JSON forbids.
  const text = readFileSync(resolve(STEP_DIR, file), "utf8").replace(/^﻿/, "");
  const request = check(parse(text), dryRun);
  password = request.origin.password;
  console.log(`${dryRun ? "Dry run for" : "Creating"} ${request.name}: ${request.origin.user} on database "${request.origin.database}" at ${request.origin.host}, caching off.`);

  // Compact JSON, one argument, no shell.
  const result = spawnSync(process.execPath, [CF, "hyperdrive", "create", "--body", JSON.stringify(request), ...(dryRun ? ["--dry-run"] : [])], {
    cwd: STEP_DIR,
    encoding: "utf8",
    shell: false,
  });
  if (result.status !== 0) {
    throw new RequestError(`cf refused it: ${scrub(`${result.stderr ?? ""}${result.stdout ?? ""}`, password).trim() || `exit code ${result.status}`}`);
  }
  const output = (result.stdout ?? "").trim();
  if (dryRun) {
    // cf's dry run shows the request it would send, with the password redacted.
    const shown = parse(output.slice(output.indexOf("{")));
    const body = isRecord(shown) && isRecord(shown.body) ? shown.body : undefined;
    const same = body !== undefined && isRecord(body.origin) && body.name === request.name && body.origin.host === request.origin.host && body.origin.database === request.origin.database;
    if (!same) throw new RequestError("cf did not read the request back as written. Nothing was created.");
    console.log("cf read the request correctly. Nothing was created. Run it again without --dry-run to create the config.");
  } else {
    const id = /"id"\s*:\s*"([0-9a-f]{32})"/.exec(output)?.[1];
    if (!id) throw new RequestError("cf finished, but its output had no config ID. Check the Hyperdrive list in the dashboard before trying again, so you don't create it twice.");
    console.log(`id: ${id}`);
    console.log("Now put PASTE-PASSWORD-HERE back in the file (or delete it), and save.");
  }
} catch (error) {
  // Our own errors hold no password; anything else is shown by its type only.
  console.error(error instanceof RequestError ? scrub(error.message, password) : `Failed: ${error instanceof Error ? error.name : "unknown error"}.`);
  process.exitCode = 1;
}
