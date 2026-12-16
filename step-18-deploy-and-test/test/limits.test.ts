import { describe, expect, it } from "vitest";
import cloudflareConfig from "../cloudflare.config.ts?raw";
import { ENVIRONMENTS } from "../environments";
import { REQUEST_LIMIT, SEARCH_LIMIT } from "../src/rate-limit";
import { askMcp, connectNewUser } from "./helpers";

// SECURITY.md R9: one person (or one runaway AI loop) can't use up the server
// for everyone. The write limit has its own tests in drafts.test.ts and
// user-state.test.ts; these are the two limits added in step 16.

type Body = { result?: { isError?: boolean; content: { text: string }[] }; error?: { message: string } };

// The local limiter counts in fixed windows, one for each clock minute. A test
// that crosses into the next minute would see its count start again, so begin
// early in one.
async function earlyInAMinute(): Promise<void> {
  const into = Date.now() % 60_000;
  if (into > 10_000) await scheduler.wait(60_100 - into);
}

describe("requests per user", () => {
  it("answers 429 with a time to retry once one user passes the limit, and leaves others alone", async () => {
    const [busy, calm] = [await connectNewUser(), await connectNewUser()];
    await earlyInAMinute();
    const statuses: number[] = [];
    let refused: Response | undefined;
    for (let i = 0; i < REQUEST_LIMIT.calls + 10; i += 10) {
      const batch = await Promise.all(Array.from({ length: 10 }, () => askMcp(busy.accessToken, "ping", {}, true)));
      statuses.push(...batch.map((r) => r.status));
      refused ??= batch.find((r) => r.status === 429);
    }
    expect(statuses.filter((s) => s !== 429)).toHaveLength(REQUEST_LIMIT.calls);
    expect(refused?.headers.get("Retry-After")).toBe("60");
    expect(((await refused?.json()) as Body).error?.message).toContain("Too many requests");
    expect((await askMcp(calm.accessToken, "tools/list")).status).toBe(200);
  }, 180_000);
});

describe("searches per user", () => {
  it("refuses the next search, as a tool error the AI can act on, and other tools still work", async () => {
    const user = await connectNewUser();
    const search = async () =>
      ((await (await askMcp(user.accessToken, "tools/call", { name: "search_sales_policy", arguments: { question: "Can goods be returned?" } })).json()) as Body).result;
    await earlyInAMinute();
    const results = [];
    for (let i = 0; i < SEARCH_LIMIT.calls + 5; i += 5) results.push(...(await Promise.all(Array.from({ length: 5 }, search))));
    const limited = results.filter((r) => r?.content[0]?.text.startsWith("Rate limit reached"));
    expect(limited).toHaveLength(5);
    expect(limited.every((r) => r?.isError)).toBe(true);
    const other = (await (await askMcp(user.accessToken, "tools/call", { name: "list_my_companies", arguments: {} })).json()) as Body;
    expect(other.result?.isError).toBeFalsy();
  }, 180_000);
});

describe("the numbers", () => {
  it("in cloudflare.config.ts are the ones the messages give", () => {
    const simple = (name: string) => new RegExp(`${name}: bindings\\.rateLimit\\(\\{ namespace: environment\\.rateLimitNamespaces\\.\\w+, simple: \\{ limit: (\\d+), period: (\\d+) \\} \\}\\)`).exec(cloudflareConfig)?.slice(1).map(Number);
    expect(simple("MCP_LIMITER")).toEqual([REQUEST_LIMIT.calls, REQUEST_LIMIT.periodSeconds]);
    expect(simple("SEARCH_LIMITER")).toEqual([SEARCH_LIMIT.calls, SEARCH_LIMIT.periodSeconds]);
  });

  it("count each environment separately: no two limiters share a namespace", () => {
    const namespaces = Object.values(ENVIRONMENTS).flatMap((environment) => [environment.rateLimitNamespaces.mcp, environment.rateLimitNamespaces.search]);
    expect(new Set(namespaces).size).toBe(namespaces.length);
  });
});

describe("a request that is too big", () => {
  it("is refused before it is parsed", async () => {
    const user = await connectNewUser();
    const response = await askMcp(user.accessToken, "tools/call", { name: "list_orders", arguments: { customer: "x".repeat(5_000_000) } });
    expect(response.status).toBe(413);
  });
});
