import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  type AiBinding,
  checkVectors,
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  embedderFor,
  MAX_TEXTS_PER_CALL,
  TEST_MODEL,
  testEmbed,
  testEmbedder,
  WORKERS_AI_MODEL,
  workersAiEmbedder,
  workersAiRestEmbedder,
} from "../src/embeddings";

// embed() must fail loudly on anything but one 1,024-number vector per text,
// and tests must never reach Workers AI. No database and no network here.

const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
const vectors = (count: number, length = EMBEDDING_DIMENSIONS) => Array.from({ length: count }, () => new Array<number>(length).fill(0.01));

// A fake AI binding that records each call and answers with `answer(texts)`.
function fakeAi(answer: (texts: string[]) => unknown): AiBinding & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (_model, input) => {
      calls.push(input.text);
      return answer(input.text);
    },
  };
}

describe("checkVectors: one 1,024-number vector per text, or a loud error", () => {
  it("accepts the right shape", () => {
    expect(checkVectors(vectors(2), 2, "m")).toHaveLength(2);
  });

  it.each([
    ["a vector of 768 numbers", vectors(1, 768), 1, /768 numbers.*expected 1024/],
    ["too few vectors", vectors(1), 2, /1 vector\(s\) for 2 text/],
    ["no array at all", { request_id: "x" }, 1, /no vector/],
    ["a value that isn't a number", [[...new Array(1023).fill(0), Number.NaN]], 1, /finite number/],
  ])("refuses %s", (_name, value, count, message) => {
    expect(() => checkVectors(value, count, "m")).toThrow(EmbeddingError);
    expect(() => checkVectors(value, count, "m")).toThrow(message);
  });
});

describe("workersAiEmbedder (the AI binding)", () => {
  it("calls bge-m3 in batches of at most 100 texts, and keeps the order", async () => {
    const ai = fakeAi((texts) => ({ shape: [texts.length, 1024], data: texts.map((t) => new Array(1024).fill(Number(t) / 1000)) }));
    const texts = Array.from({ length: 205 }, (_, i) => String(i + 1));
    const out = await workersAiEmbedder(ai).embed(texts);
    expect(ai.calls.map((c) => c.length)).toEqual([MAX_TEXTS_PER_CALL, MAX_TEXTS_PER_CALL, 5]);
    expect(out).toHaveLength(205);
    expect(out[204]?.[0]).toBeCloseTo(0.205);
    expect(workersAiEmbedder(ai).model).toBe(WORKERS_AI_MODEL);
  });

  it("fails loudly when the model answers with the wrong number of dimensions", async () => {
    const ai = fakeAi((texts) => ({ shape: [texts.length, 768], data: vectors(texts.length, 768) }));
    await expect(workersAiEmbedder(ai).embed(["hello"])).rejects.toThrow(/expected 1024/);
  });

  it("fails loudly on an answer with no embeddings", async () => {
    await expect(workersAiEmbedder(fakeAi(() => ({ request_id: "queued" }))).embed(["hello"])).rejects.toThrow(/no embeddings/);
  });

  it("refuses an empty text instead of embedding it", async () => {
    const ai = fakeAi(() => ({ data: vectors(1) }));
    await expect(workersAiEmbedder(ai).embed(["  "])).rejects.toThrow(/empty text/);
    expect(ai.calls).toEqual([]);
  });
});

describe("workersAiRestEmbedder (npm run embed)", () => {
  it("posts to the account's bge-m3 endpoint with the token, and reads result.data", async () => {
    const seen: { url: string; auth: string | null; body: string }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: String(init.body) });
      return Response.json({ success: true, result: { shape: [1, 1024], data: vectors(1) } });
    }) as unknown as typeof fetch;
    await workersAiRestEmbedder("acc123", "tok", fetcher).embed(["a rule"]);
    expect(seen).toEqual([
      { url: "https://api.cloudflare.com/client/v4/accounts/acc123/ai/run/@cf/baai/bge-m3", auth: "Bearer tok", body: '{"text":["a rule"]}' },
    ]);
  });

  it("explains a refused request without printing the token", async () => {
    const fetcher = (async () => Response.json({ success: false, errors: [{ message: "Authentication error" }] }, { status: 401 })) as unknown as typeof fetch;
    const attempt = workersAiRestEmbedder("acc123", "secret-token-value", fetcher).embed(["a rule"]);
    await expect(attempt).rejects.toThrow(/Authentication error.*WORKERS_AI_API_TOKEN/);
    await expect(attempt).rejects.not.toThrow(/secret-token-value/);
  });
});

describe("the test embedder", () => {
  it("is what the Worker uses in tests (EMBEDDINGS=test), so no test reaches Workers AI", () => {
    expect(env.EMBEDDINGS).toBe("test");
    expect(embedderFor(env).model).toBe(TEST_MODEL);
  });

  it("uses the AI binding when EMBEDDINGS isn't test", () => {
    expect(embedderFor({ AI: fakeAi(() => null) }).model).toBe(WORKERS_AI_MODEL);
  });

  it("gives the same 1,024 numbers, of length 1, every time", async () => {
    const [a, b] = await testEmbedder().embed(["Opened items may be returned within 14 days", "Opened items may be returned within 14 days"]);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a).toEqual(b);
    expect(Math.hypot(...(a ?? []))).toBeCloseTo(1);
  });

  it("puts texts that share words closer than texts that don't", () => {
    const rule = testEmbed("Returns: Opened items may be returned within 14 days only if they are faulty.");
    const near = testEmbed("Can a customer return an opened item that is faulty?");
    const far = testEmbed("What is the credit limit for a new customer?");
    expect(cosine(rule, near)).toBeGreaterThan(cosine(rule, far));
  });
});
