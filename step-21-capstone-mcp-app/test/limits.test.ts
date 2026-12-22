import { describe, expect, it } from "vitest";
import cloudflareConfig from "../cloudflare.config.ts?raw";
import { ENVIRONMENTS } from "../environments";
import { REQUEST_LIMIT } from "../src/rate-limit";
import { askMcp, connectNewUser } from "./helpers";

// SECURITY.md R9: one person (or one runaway AI loop) can't use up the server
// for everyone. (Step 20's search limit went with search by meaning; the
// write limit in UserState gets its tests back with the PO draft.)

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

describe("the numbers", () => {
  it("in cloudflare.config.ts are the ones the messages give", () => {
    const simple = (name: string) => new RegExp(`${name}: bindings\\.rateLimit\\(\\{ namespace: environment\\.rateLimitNamespace, simple: \\{ limit: (\\d+), period: (\\d+) \\} \\}\\)`).exec(cloudflareConfig)?.slice(1).map(Number);
    expect(simple("MCP_LIMITER")).toEqual([REQUEST_LIMIT.calls, REQUEST_LIMIT.periodSeconds]);
  });

  it("count each environment separately: no two limiters share a namespace", () => {
    const namespaces = Object.values(ENVIRONMENTS).map((environment) => environment.rateLimitNamespace);
    expect(new Set(namespaces).size).toBe(namespaces.length);
  });
});

describe("a request that is too big", () => {
  it("is refused before it is parsed", async () => {
    const user = await connectNewUser();
    const response = await askMcp(user.accessToken, "tools/call", { name: "list_company_members", arguments: { cursor: "x".repeat(5_000_000) } });
    expect(response.status).toBe(413);
  });
});
