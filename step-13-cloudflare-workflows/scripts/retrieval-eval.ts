// The retrieval eval itself (book lesson 19.16), shared by the command line
// (scripts/eval-retrieval.ts) and the test suite (test/retrieval-eval.test.ts).
// It imports nothing from Node, so it runs in both. Each search runs through
// asCompany(), which the caller provides: one read-only transaction with the
// connector role's rights and the company set for row-level security.
import type { Query } from "../src/db.ts";
import { type Embedder, toPgVector } from "../src/embeddings.ts";
import { nearestPassages, nearestProducts, thresholdFor } from "../src/policies/search.ts";

export type Expected = { document: string; line: number }[] | "abstain";
export interface PolicySet {
  pass: Record<string, { found_top3: number; abstained: number }>;
  questions: { company: string; question: string; expect: Expected }[];
}
export interface ProductSet {
  pass: Record<string, { found_first: number; abstained: number }>;
  requests: { company: string; request: string; expect: string }[];
  codes: { requests: { company: string; request: string; expect: string }[] };
}
export type AsCompany = <T>(orgId: string, work: (query: Query) => Promise<T>) => Promise<T>;
export type Log = (line: string) => void;
export interface EvalResult {
  got: Record<string, number>;
  // true when a number is below the question set's pass mark for this model.
  failed: boolean;
}

const short = (org: string) => org.replace("demo-", "").replace(/-.*/, "");
const pad = (text: string, width: number) => (text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width));

export async function evalPolicies(set: PolicySet, asCompany: AsCompany, embedder: Embedder, log: Log = console.log): Promise<EvalResult> {
  const threshold = thresholdFor("policy", embedder.model);
  let found = 0;
  let answerable = 0;
  let abstained = 0;
  let offTopic = 0;
  const hitScores: number[] = [];
  const offTopicScores: number[] = [];
  log(`Policies (threshold ${threshold}): top three results, * = the expected rule`);
  for (const q of set.questions) {
    const top = await asCompany(q.company, (query) => nearestPassages(query, q.company, embedder, q.question));
    const best = top[0]?.similarity ?? 0;
    const isExpected = (d: string, l: number) => q.expect !== "abstain" && q.expect.some((e) => e.document === d && e.line === l);
    const shown = top.map((p) => `${isExpected(p.document, p.line) ? "*" : ""}${p.document}:${p.line} ${p.similarity.toFixed(3)}`).join("  ");
    let verdict: string;
    if (q.expect === "abstain") {
      offTopic += 1;
      offTopicScores.push(best);
      const ok = best < threshold;
      if (ok) abstained += 1;
      verdict = ok ? "abstained ✓" : "ANSWERED ✗";
    } else {
      answerable += 1;
      const hit = top.find((p) => isExpected(p.document, p.line));
      if (hit) hitScores.push(hit.similarity);
      const ok = hit !== undefined && hit.similarity >= threshold;
      if (ok) found += 1;
      verdict = ok ? "found ✓" : hit ? "below threshold ✗" : "MISSED ✗";
    }
    log(`  ${pad(short(q.company), 7)} ${pad(q.question, 62)} ${pad(verdict, 18)} ${shown}`);
  }
  log(`  found in the top three: ${found}/${answerable}   abstained when it should: ${abstained}/${offTopic}`);
  log(separation(hitScores, offTopicScores, "expected rule"));
  const got = { found_top3: found, abstained };
  return { got, failed: belowPass("policies", set.pass[embedder.model], got, log) };
}

export async function evalProducts(set: ProductSet, asCompany: AsCompany, embedder: Embedder, log: Log = console.log): Promise<EvalResult> {
  const threshold = thresholdFor("product", embedder.model);
  let found = 0;
  let answerable = 0;
  let abstained = 0;
  let offTopic = 0;
  const hitScores: number[] = [];
  const offTopicScores: number[] = [];
  log(`\nProducts (threshold ${threshold}): top three results, * = the expected product`);
  for (const r of set.requests) {
    const top = await asCompany(r.company, (query) => nearestProducts(query, r.company, embedder, r.request));
    const best = top[0]?.similarity ?? 0;
    const shown = top.map((p) => `${p.name === r.expect ? "*" : ""}${p.name} ${p.similarity.toFixed(3)}`).join("  ");
    let verdict: string;
    if (r.expect === "abstain") {
      offTopic += 1;
      offTopicScores.push(best);
      const ok = best < threshold;
      if (ok) abstained += 1;
      verdict = ok ? "abstained ✓" : "ANSWERED ✗";
    } else {
      answerable += 1;
      const first = top[0];
      const ok = first?.name === r.expect && first.similarity >= threshold;
      if (first?.name === r.expect) hitScores.push(first.similarity);
      if (ok) found += 1;
      verdict = ok ? "found first ✓" : first?.name === r.expect ? "below threshold ✗" : "MISSED ✗";
    }
    log(`  ${pad(short(r.company), 7)} ${pad(r.request, 36)} ${pad(verdict, 18)} ${shown}`);
  }
  log(`  found first: ${found}/${answerable}   abstained when it should: ${abstained}/${offTopic}`);
  log(separation(hitScores, offTopicScores, "expected product"));
  const got = { found_first: found, abstained };
  return { got, failed: belowPass("products", set.pass[embedder.model], got, log) };
}

// The range a threshold can sit in and still get every question right: above
// the best off-topic score, at or below the weakest expected answer.
function separation(hits: number[], offTopic: number[], what: string): string {
  const low = Math.max(...offTopic, 0);
  const high = Math.min(...hits, 1);
  return low < high
    ? `  tuning: best off-topic score ${low.toFixed(3)}, weakest ${what} ${high.toFixed(3)}: a threshold above ${low.toFixed(3)} and at most ${high.toFixed(3)} gets all of these right.`
    : `  tuning: best off-topic score ${low.toFixed(3)} is not below the weakest ${what} ${high.toFixed(3)}: no threshold gets all of these right.`;
}

function belowPass(name: string, pass: Record<string, number> | undefined, got: Record<string, number>, log: Log): boolean {
  if (!pass) {
    log(`  (no pass mark for this model in evals/: nothing to compare with)`);
    return false;
  }
  const drops = Object.entries(pass).filter(([key, mark]) => (got[key] ?? 0) < mark);
  for (const [key, mark] of drops) log(`  ${name}: ${key} is ${got[key]}, below the pass mark ${mark}.`);
  return drops.length > 0;
}

// Search by meaning, by words, and both merged, for the code questions.
export async function codesExperiment(set: ProductSet, asCompany: AsCompany, embedder: Embedder, log: Log = console.log): Promise<void> {
  log("\nProduct codes: the expected product's place in each ranking (1 = first, - = not found)");
  for (const r of set.codes.requests) {
    const ranks = await asCompany(r.company, async (query) => {
      const [vector] = await embedder.embed([r.request]);
      const meaning = await query<{ name: string }>(
        `SELECT name FROM products WHERE org_id = $1 AND description_model = $3 ORDER BY description_embedding <=> $2::vector`,
        [r.company, toPgVector(vector ?? []), embedder.model],
      );
      // 'simple' keeps codes such as a4, 500ml and 5kg as they are (no
      // stemming), over the name and the description together.
      const words = await query<{ name: string }>(
        `SELECT name FROM products
         WHERE org_id = $1 AND to_tsvector('simple', name || ' ' || coalesce(description, '')) @@ plainto_tsquery('simple', $2)
         ORDER BY ts_rank(to_tsvector('simple', name || ' ' || coalesce(description, '')), plainto_tsquery('simple', $2)) DESC`,
        [r.company, r.request],
      );
      // Reciprocal rank fusion (19.14): each list gives 1 / (60 + place).
      const score = new Map<string, number>();
      for (const list of [meaning, words]) list.forEach((row, i) => score.set(row.name, (score.get(row.name) ?? 0) + 1 / (60 + i + 1)));
      const hybrid = [...score.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => ({ name }));
      const place = (list: { name: string }[]) => {
        const i = list.findIndex((row) => row.name === r.expect);
        return i < 0 ? "-" : String(i + 1);
      };
      return { meaning: place(meaning), words: place(words), hybrid: place(hybrid) };
    });
    log(`  ${pad(short(r.company), 7)} ${pad(`"${r.request}"`, 10)} ${pad(r.expect, 22)} meaning ${ranks.meaning}   words ${ranks.words}   hybrid ${ranks.hybrid}`);
  }
}

