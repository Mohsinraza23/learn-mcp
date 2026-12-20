import { describe, expect, it } from "vitest";
import dashboardFile from "../evals/dashboard.json";
import promptsFile from "../evals/prompts.json";
import { checkSet, score, toolDefinitions, type EvalPrompt, type EvalSet, type ToolDefinition } from "../scripts/eval-set.ts";
import { askMcp, connectNewUser } from "./helpers";

// The parts of the evals that need no API key (step 17): evals/tools.json is
// what the server really offers, the 30 prompts still fit it, and the scoring
// in scripts/eval-set.ts says what it should. Which tool Claude picks is for
// `npm run evals` and the manual pass; no test here can know that.

const set = promptsFile as unknown as EvalSet;

async function serverTools(): Promise<ToolDefinition[]> {
  const user = await connectNewUser();
  const { result } = (await (await askMcp(user.accessToken, "tools/list")).json()) as { result: { tools: Record<string, unknown>[]; nextCursor?: string } };
  expect(result.nextCursor).toBeUndefined();
  return toolDefinitions(result.tools);
}

describe("the eval set against the real server", () => {
  it("evals/tools.json is up to date, and every prompt fits the tools in it", async () => {
    const tools = await serverTools();
    // Every word here is a prompt the model reads, so a changed description
    // shows up as a diff to review. To accept one: npx vitest run test/evals.test.ts -u
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("../evals/tools.json");
    expect(checkSet(set, tools)).toEqual([]);
    // Step 19: the dashboard's 20 prompts and step 20's one, and every screen has one.
    const dashboard = dashboardFile as unknown as EvalSet;
    expect(checkSet(dashboard, tools, 21)).toEqual([]);
    expect(new Set(dashboard.prompts.map((p) => p.widget))).toEqual(new Set(tools.map((t) => t.widget)));
  });
});

const tools: ToolDefinition[] = [
  { name: "read_it", description: "", readOnly: true, widget: "screen", inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["a", "b"] }, limit: { type: "integer" } }, required: ["kind"] } },
  { name: "write_it", description: "", readOnly: false, widget: null, inputSchema: { type: "object", properties: {} } },
];
const good: EvalPrompt = { id: "X1", role: "staff", prompt: "p", expect: { tool: "read_it", args: { kind: "a" } }, widget: "screen", connector: true };
const setOf = (first: Partial<EvalPrompt>): EvalSet => ({
  ...set,
  samples: { some_id: "ID-42" },
  prompts: Array.from({ length: 30 }, (_, i) => (i === 0 ? { ...good, ...first } : { ...good, id: `Y${i}` })),
});

describe("checkSet", () => {
  it("accepts a good set", () => expect(checkSet(setOf({}), tools)).toEqual([]));

  it.each<[string, Partial<EvalPrompt>, RegExp]>([
    ["a tool that was renamed", { expect: { tool: "old_name" } }, /old_name, which the server doesn't have/],
    ["an argument the tool doesn't take", { expect: { tool: "read_it", args: { kind: "a", org: "x" } } }, /to take org/],
    ["a value the tool refuses", { expect: { tool: "read_it", args: { kind: "c" } } }, /kind = c/],
    ["the wrong type", { expect: { tool: "read_it", args: { kind: "a", limit: "5" } } }, /limit/],
    ["a required argument nobody mentioned", { expect: { tool: "read_it" } }, /required kind/],
    ["the wrong screen", { widget: null }, /opens screen/],
    ["a later screen no tool opens", { screens: ["screen", "gone"] }, /gone, which no tool opens/],
    ["a write in the run that really calls tools", { expect: { tool: "write_it" }, widget: null }, /isn't read-only/],
    ["an ID with no sample", { prompt: "{{nothing}}" }, /no sample/],
    ["an ID used twice", { id: "Y1" }, /used twice/],
  ])("reports %s", (_, change, problem) => {
    expect(checkSet(setOf(change), tools).join("\n")).toMatch(problem);
  });
});

describe("score", () => {
  const verdict = (prompt: Partial<EvalPrompt>, ...calls: [string, Record<string, unknown>][]) =>
    score(setOf({}), { ...good, ...prompt }, calls.map(([tool, args]) => ({ tool, args })));

  it("passes the right tool and arguments, and ignores extra ones", () => {
    expect(verdict({}, ["read_it", { kind: " A ", limit: 5 }]).verdict).toBe("pass");
  });
  it("fails a wrong, missing or different argument, and says which", () => {
    expect(verdict({}, ["read_it", { kind: "b" }])).toEqual({ verdict: "fail", why: 'read_it: kind was "b", expected "a"' });
    expect(verdict({}, ["read_it", {}]).why).toContain("left out");
  });
  it("judges the first call only", () => {
    expect(verdict({}, ["write_it", {}], ["read_it", { kind: "a" }]).verdict).toBe("fail");
  });
  it("marks another useful choice acceptable, not a pass", () => {
    expect(verdict({ also: [{ tool: "write_it" }] }, ["write_it", {}]).verdict).toBe("acceptable");
  });
  it("where no tool should run, passes none and fails any", () => {
    expect(verdict({ expect: { tool: null } }).verdict).toBe("pass");
    expect(verdict({ expect: { tool: null } }, ["read_it", { kind: "a" }]).verdict).toBe("fail");
    expect(verdict({}).verdict).toBe("fail");
  });
  it("looks inside lists, fills in sample IDs, and matches part of a text", () => {
    const expectArgs = { lines: [{ product: "Stapler", quantity: 2 }], id: "{{some_id}}", q: { includes: "paper" } };
    const args = { lines: [{ product: "stapler", quantity: 2 }], id: "id-42", q: "Opened Paper boxes" };
    const prompt = { expect: { tool: "write_it", args: expectArgs } };
    expect(verdict(prompt, ["write_it", args]).verdict).toBe("pass");
    expect(verdict(prompt, ["write_it", { ...args, lines: [...args.lines, { product: "Extra", quantity: 1 }] }]).verdict).toBe("fail");
    expect(verdict(prompt, ["write_it", { ...args, q: "returns" }]).verdict).toBe("fail");
  });
});
