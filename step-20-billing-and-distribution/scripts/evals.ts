// Checks whether Claude picks the right tool for what people really type.
//
//   npm run evals -- --check        free: does evals/prompts.json still fit the tools?
//   npm run evals -- --manual       free: print the checklist for a pass in claude.ai
//   npm run evals                   both parts below (needs an API key, costs a little)
//   npm run evals -- --part choice      part 1 only
//   npm run evals -- --part connector   part 2 only
//   npm run evals -- --url http://localhost:8787 --part choice    a local npm run dev
//   npm run evals -- --set dashboard    the dashboard's 21 prompts instead of the 30; goes with any of these
//   npm run evals -- --only S1,P3   some prompts; nothing is written to evals/results
//
// Part 1, choice only. Reads the tool definitions from the server's
// tools/list, sends each prompt to the Claude API with them, and looks at the
// first tool Claude asks for. Nothing runs, so prompts that write are safe.
//
// Part 2, for real. The prompts marked "connector" run through the MCP
// connector: Anthropic's servers call our server and the tools do run. Three
// things keep writes out: only read-only tools are enabled, the token has the
// stockroom:read scope and nothing more, and --check refuses a marked prompt
// whose tool writes. The connector returns no screens; those are for the
// manual pass.
//
// Results go to evals/results/. The first full run is kept as <part>-first.md
// and never overwritten, so you can see what later changes did.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { checkSet, manualTable, promptText, resultsTable, score, toolDefinitions, toolsWithoutPrompt, type Call, type EvalPrompt, type EvalSet, type ResultRow, type ToolDefinition } from "./eval-set.ts";
import { signIn, SignInError } from "./sign-in.ts";

class EvalError extends Error {}

const here = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url).href);
const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const base = new URL(option("--url") ?? "https://learn-mcp-step-20.mohsinrazaai90.workers.dev").origin;
const model = option("--model") ?? "claude-opus-5-5";
const only = option("--only")?.split(",");
const MAX_TOKENS = 16_000;
// A long search through tools can pause; more rounds than this is a runaway.
const MAX_ROUNDS = 5;

// The two sets: the 30 prompts over every tool, and step 19's 20 over the
// dashboard's screens. Each has a checklist for the manual pass.
const SETS = {
  tools: { file: "evals/prompts.json", manual: "evals/MANUAL.md", size: 30, results: "" },
  dashboard: { file: "evals/dashboard.json", manual: "evals/DASHBOARD.md", size: 21, results: "dashboard-" },
} as const;
const setName = option("--set") ?? "tools";
if (setName !== "tools" && setName !== "dashboard") {
  console.error("--set takes tools or dashboard.");
  process.exit(1);
}
const chosen = SETS[setName];
const set = JSON.parse(readFileSync(here(chosen.file), "utf8")) as EvalSet;

// What the model knows besides the tools. claude.ai has its own, much longer,
// instructions, which is one reason the manual pass is still needed.
const systemFor = (prompt: EvalPrompt) =>
  `You are helping ${prompt.role === "manager" ? "the sales manager, an admin," : "a member of the sales staff"} at ${set.company} through their Stockroom connector. Today is ${set.today}. Use a tool when it helps, and none when it doesn't.`;

function apiKey(): string {
  const file = here(".dev.vars");
  const key = process.env.ANTHROPIC_API_KEY || (existsSync(file) ? parseEnv(readFileSync(file, "utf8")).ANTHROPIC_API_KEY : undefined);
  if (!key) {
    throw new EvalError(
      [
        "Stopped: there is no ANTHROPIC_API_KEY, so nothing was sent and nothing was spent.",
        "The automated evals call the Claude API, which needs a key and credit from https://platform.claude.com.",
        "With a key, add this line to .dev.vars (git-ignored):  ANTHROPIC_API_KEY=...",
        "Without one:  npm run evals -- --check   checks the set for free,",
        `and ${chosen.manual} is the same ${chosen.size} prompts to try in claude.ai.`,
      ].join("\n"),
    );
  }
  return key;
}

// ---- Free modes ---------------------------------------------------------------------------

function check(tools: readonly ToolDefinition[], from: string): void {
  const problems = checkSet(set, tools, chosen.size);
  // The checklist is a copy for people. It must not fall behind.
  const manual = readFileSync(here(chosen.manual), "utf8").replace(/\r\n/g, "\n");
  const inManual = new Set(manual.split("\n").map(withoutAnswers));
  for (const line of manualTable(set).split("\n").slice(2)) if (!inManual.has(withoutAnswers(line))) problems.push(`${chosen.manual}: row ${line.split("|")[1]?.trim()} is missing or out of date. Print it with --manual.`);
  if (problems.length > 0) throw new EvalError(`The eval set doesn't fit ${from}:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  console.log(`The ${set.prompts.length} prompts fit ${from} (${tools.length} tools): every expected tool, argument and screen exists, and the ${set.prompts.filter((p) => p.connector).length} connector prompts only read.`);
  console.log(`No prompt covers: ${toolsWithoutPrompt(set, tools).join(", ")}.`);
}
// A checklist row up to its result columns, which the person fills in.
const withoutAnswers = (line: string) => line.split(/(?<!\\)\|/).slice(0, 7).join("|").trim();

const snapshot = () => JSON.parse(readFileSync(here("evals/tools.json"), "utf8")) as ToolDefinition[];

// ---- The server -------------------------------------------------------------------------------

async function listTools(token: string): Promise<ToolDefinition[]> {
  const tools: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  do {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          ...(cursor ? { cursor } : {}),
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const body = (await response.json().catch(() => ({}))) as { result?: { tools: Record<string, unknown>[]; nextCursor?: string } };
    if (!body.result) throw new EvalError(`tools/list answered HTTP ${response.status}.`);
    tools.push(...body.result.tools);
    cursor = body.result.nextCursor;
  } while (cursor);
  return toolDefinitions(tools);
}

// ---- Part 1: which tool does Claude ask for? -----------------------------------------------------

const spent = { input: 0, cached: 0, output: 0 };
function count(usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): void {
  spent.input += usage.input_tokens + (usage.cache_creation_input_tokens ?? 0);
  spent.cached += usage.cache_read_input_tokens ?? 0;
  spent.output += usage.output_tokens;
}

async function choose(client: Anthropic, tools: readonly ToolDefinition[], prompt: EvalPrompt): Promise<ResultRow> {
  const definitions = tools.map((tool, i): Anthropic.Tool => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
    // The definitions are the same for every prompt and by far the longest
    // part, so all but the first request read them from the cache.
    ...(i === tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
  }));
  // No fallback model: an answer from another model would be scored as this one's.
  const response = await client.messages.create({
    model,
    max_tokens: MAX_TOKENS,
    output_config: { effort: "medium" },
    system: systemFor(prompt),
    tools: definitions,
    messages: [{ role: "user", content: promptText(set, prompt) }],
  });
  count(response.usage);
  if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") return { prompt, calls: [], score: { verdict: "fail", why: `no choice: the answer ended with ${response.stop_reason}` } };
  const calls = response.content.filter((block) => block.type === "tool_use").map((block): Call => ({ tool: block.name, args: block.input as Record<string, unknown> }));
  return { prompt, calls, score: score(set, prompt, calls) };
}

// ---- Part 2: does it work for real? -------------------------------------------------------------------

async function runForReal(client: Anthropic, tools: readonly ToolDefinition[], token: string, prompt: EvalPrompt): Promise<ResultRow> {
  const readOnly = tools.filter((tool) => tool.readOnly).map((tool) => tool.name);
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: promptText(set, prompt) }];
  const calls: Call[] = [];
  let failed = 0;
  for (let round = 1; ; round++) {
    const response = await client.beta.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      betas: ["mcp-client-2025-11-20"],
      output_config: { effort: "medium" },
      system: systemFor(prompt),
      mcp_servers: [{ type: "url", url: `${base}/mcp`, name: "stockroom", authorization_token: token }],
      // Everything off, then only the read-only tools on.
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs: Object.fromEntries(readOnly.map((name) => [name, { enabled: true }])) }],
      messages,
    });
    count(response.usage);
    for (const block of response.content) {
      if (block.type === "mcp_tool_use") calls.push({ tool: block.name, args: block.input as Record<string, unknown> });
      if (block.type === "mcp_tool_result" && block.is_error) failed++;
    }
    if (response.stop_reason !== "pause_turn") {
      if (response.stop_reason !== "end_turn") return { prompt, calls, score: { verdict: "fail", why: `the answer ended with ${response.stop_reason}` } };
      if (args.includes("--show")) console.log(`\n${prompt.id} ${prompt.prompt}\n${response.content.map((block) => (block.type === "text" ? block.text : "")).join("")}\n`);
      break;
    }
    if (round === MAX_ROUNDS) return { prompt, calls, score: { verdict: "fail", why: `still going after ${MAX_ROUNDS} rounds` } };
    messages.push({ role: "assistant", content: response.content as Anthropic.Beta.BetaContentBlockParam[] });
  }
  if (failed > 0) return { prompt, calls, score: { verdict: "fail", why: `${failed} tool call(s) came back as an error` } };
  return { prompt, calls, score: score(set, prompt, calls) };
}

// ---- Running --------------------------------------------------------------------------------------------

async function run(part: "choice" | "connector", prompts: readonly EvalPrompt[], one: (prompt: EvalPrompt) => Promise<ResultRow>): Promise<void> {
  console.log(`\n${part === "choice" ? "Part 1, choice only (nothing runs)" : "Part 2, through the MCP connector (read-only tools run)"}`);
  const rows: ResultRow[] = [];
  // One at a time: the second request can then read what the first one cached.
  for (const prompt of prompts) {
    const row = await one(prompt);
    rows.push(row);
    console.log(`  ${prompt.id.padEnd(3)} ${row.score.verdict.padEnd(10)} ${row.calls.map((call) => call.tool).join(", ") || "no tool"}${row.score.why ? `  (${row.score.why})` : ""}`);
  }
  if (only) return;
  const text = `# Evals: ${part}\n\n${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC, ${model}, ${base}\n\n${resultsTable(rows)}\n`;
  const first = here(`evals/results/${chosen.results}${part}-first.md`);
  const file = existsSync(first) ? `evals/results/${chosen.results}${part}-latest.md` : `evals/results/${chosen.results}${part}-first.md`;
  mkdirSync(here("evals/results"), { recursive: true });
  writeFileSync(here(file), text);
  console.log(`Wrote ${file}.`);
}

try {
  const part = option("--part");
  if (part !== undefined && part !== "choice" && part !== "connector") throw new EvalError("--part takes choice or connector.");
  const unknown = only?.filter((id) => !set.prompts.some((p) => p.id === id)) ?? [];
  if (unknown.length > 0) throw new EvalError(`There is no prompt ${unknown.join(", ")}.`);
  if (args.includes("--manual")) console.log(manualTable(set));
  else if (args.includes("--check")) check(snapshot(), "evals/tools.json");
  else {
    const client = new Anthropic({ apiKey: apiKey() });
    if (part !== "choice" && !base.startsWith("https://")) throw new EvalError("Part 2 needs the deployed server: Anthropic's servers must be able to reach it. Add --part choice.");
    console.log(`${base}\nOnly the stockroom:read scope is asked for, so this run can't change anything.`);
    const token = await signIn({ base, clientName: "Stockroom evals script", scope: "openid stockroom:read", openBrowser: !args.includes("--no-open") });
    const tools = await listTools(token);
    check(tools, base);
    const prompts = set.prompts.filter((p) => !only || only.includes(p.id));
    if (part !== "connector") await run("choice", prompts, (prompt) => choose(client, tools, prompt));
    if (part !== "choice") await run("connector", prompts.filter((p) => p.connector), (prompt) => runForReal(client, tools, token, prompt));
    console.log(`\nTokens: ${spent.input} in, ${spent.cached} more read from the cache, ${spent.output} out.`);
  }
} catch (error) {
  // Most specific first. None of these messages holds the key or the token.
  if (error instanceof EvalError || error instanceof SignInError) console.error(error.message);
  else if (error instanceof Anthropic.AuthenticationError) console.error("The Claude API refused the ANTHROPIC_API_KEY.");
  else if (error instanceof Anthropic.RateLimitError) console.error("The Claude API's rate limit was reached. Wait a minute, then try again.");
  else if (error instanceof Anthropic.APIError) console.error(`The Claude API answered ${error.status ?? "nothing"}: ${error.message}`);
  else console.error(error);
  process.exit(1);
}
