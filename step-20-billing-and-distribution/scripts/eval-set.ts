// The eval set's rules, with no network and no files, so the tests check them
// for free: what a prompt looks like, whether the set still fits the server's
// tools, and how one answer is scored. scripts/evals.ts does the running.

// A value Claude must send. Plain values must be equal; text is compared
// without capitals or outer spaces, and { includes } asks only for a part.
export type Expected = string | number | boolean | { includes: string } | Expected[] | { [key: string]: Expected };
export interface Choice {
  // null: no tool should run.
  tool: string | null;
  args?: Record<string, Expected>;
}
export interface EvalPrompt {
  id: string;
  role: "manager" | "staff";
  prompt: string;
  expect: Choice;
  widget: string | null;
  // A skill the request should load, and every screen it should end up showing,
  // in order, when that is more than the first. People check both: the score
  // is for the first call only.
  skill?: string;
  screens?: string[];
  also?: Choice[];
  connector?: boolean;
  look_for?: string;
}
export interface EvalSet {
  about: string;
  today: string;
  company: string;
  samples: Record<string, string>;
  prompts: EvalPrompt[];
}

// One tool as the model sees it: evals/tools.json holds these.
export interface ToolDefinition {
  name: string;
  description: string;
  readOnly: boolean;
  widget: string | null;
  inputSchema: JsonSchema;
}
interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  items?: JsonSchema;
  [key: string]: unknown;
}

export interface Call {
  tool: string;
  args: Record<string, unknown>;
}
export type Verdict = "pass" | "acceptable" | "fail";
export interface Score {
  verdict: Verdict;
  why: string;
}

// From a tools/list result to the parts a choice depends on.
export function toolDefinitions(tools: readonly Record<string, unknown>[]): ToolDefinition[] {
  return tools.map((tool) => {
    const annotations = tool.annotations as { readOnlyHint?: boolean } | undefined;
    const meta = tool._meta as { ui?: { resourceUri?: string } } | undefined;
    return {
      name: String(tool.name),
      description: String(tool.description),
      readOnly: annotations?.readOnlyHint === true,
      // "ui://stockroom/sales-chart.html" -> "sales-chart"
      widget: meta?.ui?.resourceUri?.replace(/^.*\/|\.html$/g, "") ?? null,
      inputSchema: tool.inputSchema as JsonSchema,
    };
  });
}

// The prompt as typed, with sample IDs where a real run has ones from before.
export const promptText = (set: EvalSet, prompt: EvalPrompt): string => fill(set, prompt.prompt);
const fill = (set: EvalSet, text: string): string => text.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => set.samples[name] ?? whole);

// ---- The free check: does the set still fit the server? ------------------------

export function checkSet(set: EvalSet, tools: readonly ToolDefinition[], size = 30): string[] {
  const problems: string[] = [];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  if (set.prompts.length !== size) problems.push(`The set has ${set.prompts.length} prompts, not ${size}.`);
  const screens = new Set(tools.map((tool) => tool.widget));
  const ids = set.prompts.map((p) => p.id);
  for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) problems.push(`${id}: used twice.`);

  for (const prompt of set.prompts) {
    const say = (problem: string) => problems.push(`${prompt.id}: ${problem}`);
    if (/\{\{/.test(promptText(set, prompt))) say("has a {{placeholder}} with no sample.");
    for (const choice of [prompt.expect, ...(prompt.also ?? [])]) {
      if (choice.tool === null) {
        if (choice.args && Object.keys(choice.args).length > 0) say("expects arguments but no tool.");
        continue;
      }
      const tool = byName.get(choice.tool);
      if (!tool) {
        say(`expects ${choice.tool}, which the server doesn't have.`);
        continue;
      }
      for (const [name, value] of Object.entries(choice.args ?? {})) {
        const schema = tool.inputSchema.properties?.[name];
        if (!schema) say(`expects ${choice.tool} to take ${name}, which it doesn't.`);
        else if (schema.enum && typeof value !== "object" && !schema.enum.includes(value)) say(`expects ${name} = ${String(value)}, which ${choice.tool} refuses.`);
        else if (schema.type && !fitsType(value, schema.type)) say(`expects ${name} to be something other than ${choice.tool}'s ${schema.type}.`);
      }
      // A required argument nobody wrote down is a gap in the expectation. An
      // order's confirmation is never required, so it doesn't count here.
      if (choice === prompt.expect) for (const name of tool.inputSchema.required ?? []) if (!(name in (choice.args ?? {}))) say(`doesn't say what ${choice.tool}'s required ${name} should be.`);
    }
    const expected = prompt.expect.tool === null ? undefined : byName.get(prompt.expect.tool);
    if (expected && expected.widget !== prompt.widget) say(`expects the screen ${prompt.widget ?? "none"}, but ${expected.name} opens ${expected.widget ?? "none"}.`);
    if (!expected && prompt.widget) say("expects a screen but no tool.");
    if (prompt.screens && prompt.screens[0] !== prompt.widget) say("lists screens that don't start with its widget.");
    for (const screen of prompt.screens ?? []) if (!screens.has(screen)) say(`expects the screen ${screen}, which no tool opens.`);
    // The connector run really calls tools, so nothing that writes may be in it.
    if (prompt.connector && !expected?.readOnly) say("is marked connector, but its tool isn't read-only.");
  }
  return problems;
}

function fitsType(value: Expected, type: string): boolean {
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "string") return typeof value === "string" || (typeof value === "object" && "includes" in value);
  return typeof value === type;
}

export const toolsWithoutPrompt = (set: EvalSet, tools: readonly ToolDefinition[]): string[] => {
  const used = new Set(set.prompts.map((p) => p.expect.tool));
  return tools.map((t) => t.name).filter((name) => !used.has(name));
};

// ---- Scoring one answer ------------------------------------------------------------

// Only the first call counts: it is the choice the tool descriptions led to.
// What comes after depends on results, which the choice-only run doesn't have.
export function score(set: EvalSet, prompt: EvalPrompt, calls: readonly Call[]): Score {
  const first = calls[0];
  const wanted = prompt.expect.tool ?? "no tool";
  const got = first?.tool ?? "no tool";
  const fits = (choice: Choice): string | null => {
    if (choice.tool !== (first?.tool ?? null)) return `chose ${got}, not ${wanted}`;
    for (const [name, value] of Object.entries(choice.args ?? {})) {
      const actual = first?.args[name];
      if (!matches(set, value, actual)) return `${got}: ${name} was ${actual === undefined ? "left out" : short(actual)}, expected ${short(value)}`;
    }
    return null;
  };
  const problem = fits(prompt.expect);
  if (problem === null) return { verdict: "pass", why: "" };
  if ((prompt.also ?? []).some((choice) => fits(choice) === null)) return { verdict: "acceptable", why: `chose ${got}; ${wanted} was expected` };
  return { verdict: "fail", why: problem };
}

function matches(set: EvalSet, expected: Expected, actual: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((value, i) => matches(set, value, actual[i]));
  if (typeof expected === "object") {
    if (typeof expected.includes === "string") return typeof actual === "string" && plain(actual).includes(plain(expected.includes));
    return typeof actual === "object" && actual !== null && Object.entries(expected).every(([key, value]) => matches(set, value, (actual as Record<string, unknown>)[key]));
  }
  if (typeof expected === "string") return typeof actual === "string" && plain(actual) === plain(fill(set, expected));
  return actual === expected;
}
const plain = (text: string) => text.trim().toLowerCase();
const short = (value: unknown) => {
  const text = JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};

// ---- Writing it down --------------------------------------------------------------------

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " / ");
export const choiceText = (choice: Choice): string => {
  const args = Object.entries(choice.args ?? {}).map(([name, value]) => `${name}: ${typeof value === "object" && !Array.isArray(value) && typeof value.includes === "string" ? `contains "${value.includes}"` : JSON.stringify(value)}`);
  return choice.tool === null ? "no tool" : choice.tool + (args.length ? ` (${args.join(", ")})` : "");
};

export interface ResultRow {
  prompt: EvalPrompt;
  calls: readonly Call[];
  score: Score;
}
export function resultsTable(rows: readonly ResultRow[]): string {
  const count = (verdict: Verdict) => rows.filter((row) => row.score.verdict === verdict).length;
  return [
    `**${count("pass")} of ${rows.length} passed**, ${count("acceptable")} acceptable, ${count("fail")} failed.`,
    "",
    "| # | Prompt | Expected | Chosen first | Result | Why |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map(({ prompt, calls, score: s }) => `| ${prompt.id} | ${cell(prompt.prompt)} | ${cell(choiceText(prompt.expect))} | ${calls[0]?.tool ?? "no tool"} | ${s.verdict} | ${cell(s.why)} |`),
  ].join("\n");
}

// The checklist for a person at claude.ai, where screens and confirmations
// can be judged too. `npm run evals -- --manual` prints it.
export function manualTable(set: EvalSet): string {
  // The prompt whose answer holds the ID to type: R1 in one set, D16 in the other.
  const report = set.prompts.find((p) => p.expect.tool === "start_sales_report")?.id ?? "an earlier report";
  const ids = (text: string) => text.replace(/"?\{\{report_id\}\}"?/g, `(the report ID from ${report})`).replace(/"?\{\{import_id\}\}"?/g, "(the import ID from R4)");
  return [
    "| # | As | Type this | Expected tool and main arguments | Screen | Look for | First pass | Final | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...set.prompts.map((p) => {
      const also = p.also?.length ? `<br>Also fine: ${p.also.map((choice) => choice.tool ?? "no tool").join(", ")}` : "";
      const typed = p.prompt.includes("\n") ? `${cell(p.prompt.split("\n")[0] ?? "")} (then the CSV below)` : cell(ids(p.prompt));
      return `| ${p.id} | ${p.role} | ${typed} | ${p.skill ? `${p.skill} skill, starting with<br>` : ""}${cell(ids(choiceText(p.expect)))}${also} | ${p.screens?.join(", then ") ?? p.widget ?? "none"} | ${cell(p.look_for ?? "")} | | | |`;
    }),
  ].join("\n");
}
