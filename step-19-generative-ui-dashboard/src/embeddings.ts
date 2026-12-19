// Embeddings: text in, 1,024 numbers out per text (field guide F4).
//
// Why the question and the passages must use the same model: a model places
// each text at a point in its own 1,024-dimensional space, and only points
// from the SAME space can be compared. Two models can both return 1,024
// numbers, yet number 17 means something different in each, so the cosine
// distance between a bge-m3 passage and a question embedded by any other
// model is noise. That is why every stored vector carries its model's name,
// and a search reads only rows made by the model that embedded the question.
//
// This file imports nothing, so the Worker, the Node scripts (npm run embed)
// and the tests all use the same checks and the same test embedder.

// bge-m3 returns 1,024 numbers per text; the column is vector(1024) to match.
export const EMBEDDING_DIMENSIONS = 1024;

// The model the Worker and npm run embed use.
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";

// Workers AI takes at most 100 texts in one call (the model's input schema).
export const MAX_TEXTS_PER_CALL = 100;

// Anything that turns texts into vectors. `model` is stored beside every
// vector it makes.
export interface Embedder {
  readonly model: string;
  embed(texts: readonly string[]): Promise<number[][]>;
}

// The error for a model that returned something other than one 1,024-number
// vector per text. Fails loudly: a wrong-length vector stored or searched
// with would make every result meaningless, quietly.
export class EmbeddingError extends Error {}

// Checks a model's answer, and returns it typed. `texts` is how many went in.
export function checkVectors(vectors: unknown, count: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new EmbeddingError(`${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} vector(s) for ${count} text(s).`);
  }
  vectors.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const got = Array.isArray(vector) ? vector.length : typeof vector;
      throw new EmbeddingError(`${model} returned a vector of ${got} numbers for text ${i + 1}; expected ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!vector.every((n: unknown) => typeof n === "number" && Number.isFinite(n))) {
      throw new EmbeddingError(`${model} returned a vector with a value that isn't a finite number, for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

// Runs `call` on at most MAX_TEXTS_PER_CALL texts at a time, in order, and
// checks every batch's answer.
async function inBatches(
  texts: readonly string[],
  model: string,
  call: (batch: string[]) => Promise<unknown>,
): Promise<number[][]> {
  if (texts.some((t) => t.trim() === "")) throw new EmbeddingError("Can't embed an empty text.");
  const out: number[][] = [];
  for (let start = 0; start < texts.length; start += MAX_TEXTS_PER_CALL) {
    const batch = texts.slice(start, start + MAX_TEXTS_PER_CALL);
    out.push(...checkVectors(await call(batch), batch.length, model));
  }
  return out;
}

// The shape of bge-m3's answer we use: { shape: [n, 1024], data: [[...], ...] }.
// Anything else (an async request_id, a rerank answer) is refused.
export function vectorsFromOutput(output: unknown, model: string): unknown {
  const data = (output as { data?: unknown } | null)?.data;
  if (data === undefined) throw new EmbeddingError(`${model} returned no embeddings (no "data" in its answer).`);
  return data;
}

// The smallest part of the AI binding we use, so tests can pass a fake.
export interface AiBinding {
  run(model: typeof WORKERS_AI_MODEL, input: { text: string[] }): Promise<unknown>;
}

// bge-m3 through the Worker's AI binding (cloudflare.config.ts, AI).
export function workersAiEmbedder(ai: AiBinding): Embedder {
  return {
    model: WORKERS_AI_MODEL,
    embed: (texts) => inBatches(texts, WORKERS_AI_MODEL, async (batch) => vectorsFromOutput(await ai.run(WORKERS_AI_MODEL, { text: batch }), WORKERS_AI_MODEL)),
  };
}

// bge-m3 through Workers AI's REST API, for scripts on your machine. The
// token needs the Workers AI permission only. Never logs the token.
export function workersAiRestEmbedder(accountId: string, token: string, fetcher: typeof fetch = fetch): Embedder {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${WORKERS_AI_MODEL}`;
  return {
    model: WORKERS_AI_MODEL,
    embed: (texts) =>
      inBatches(texts, WORKERS_AI_MODEL, async (batch) => {
        const response = await fetcher(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => null)) as { success?: boolean; result?: unknown; errors?: { message?: string }[] } | null;
        if (!response.ok || !body?.success) {
          const reason = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
          throw new EmbeddingError(`Workers AI refused the request: ${reason}. Check WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.`);
        }
        return vectorsFromOutput(body.result, WORKERS_AI_MODEL);
      }),
  };
}

// ---- The test embedder ----------------------------------------------------------
//
// Not a model: a fixed recipe, so unit tests and CI get the same numbers every
// time with no network and no Cloudflare login. Each word (lower-cased, with a
// few endings trimmed, common words dropped) is hashed to one of the 1,024
// positions, and the counts are scaled to length 1. Texts that share words
// point the same way; it knows nothing about synonyms ("PO" is not "purchase
// order"), which is exactly what the real model adds. Its own threshold is
// tuned separately from bge-m3's (prompt 7).
export const TEST_MODEL = "test-hash-v1";

const STOP_WORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in is it may me my no not of on or our than that the their them then there this to up us we what when where which who will with you your".split(" "),
);

export function testWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((w) => !STOP_WORDS.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w));
}

// FNV-1a, 32-bit: a small, well-known hash, the same in every runtime.
function fnv1a(word: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of testWords(text)) {
    const at = fnv1a(word) % EMBEDDING_DIMENSIONS;
    vector[at] = (vector[at] ?? 0) + 1;
  }
  const length = Math.hypot(...vector);
  // A text with no words left (only stop words) still needs a valid vector:
  // one fixed direction, which is close to nothing real.
  if (length === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((n) => n / length);
}

export function testEmbedder(): Embedder {
  return { model: TEST_MODEL, embed: (texts) => inBatches(texts, TEST_MODEL, async (batch) => batch.map(testEmbed)) };
}

// The Worker's embedder: the test embedder when EMBEDDINGS is "test" (set by
// vitest.config.ts, never in cloudflare.config.ts), otherwise bge-m3 via the AI binding.
export function embedderFor(env: { AI: AiBinding; EMBEDDINGS?: string }): Embedder {
  return env.EMBEDDINGS === "test" ? testEmbedder() : workersAiEmbedder(env.AI);
}

// A vector as pgvector reads it: '[0.1,0.2,...]', sent as a parameter and
// cast with ::vector in the SQL.
export function toPgVector(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}
