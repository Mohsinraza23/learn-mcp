import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { askMcp, connectNewUser } from "./helpers";
import { copyCompanyData, deleteCompanyData } from "./seed";

// SECURITY.md R8 and R5: no secret is written in the code, and none comes out
// of the running server in a log line, an error or a result.

const sources = import.meta.glob<string>(["../src/**/*.ts", "../scripts/*.ts", "../widgets/**/*.{ts,tsx}", "../cloudflare.config.ts", "../environments.ts", "../vite.config.ts", "../package.json", "../.dev.vars.example", "../.env.example", "../*.md"], {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("the files that go to GitHub", () => {
  it("were found", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
  });

  it.each([
    ["a database password in a connection string", /postgres(?:ql)?:\/\/[^\s:"'`/]+:(?!\*|<|\$|PASSWORD|password|replace|npg_replace|\.\.\.|user\b)[^\s@"'`]{8,}@/i],
    ["a Neon password", /npg_[A-Za-z0-9]{12,}/],
    ["a Cloudflare API token", /\b(?:cfut_|cfat_)[A-Za-z0-9_-]{20,}/],
    ["a signed token", /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/],
    ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ["a Stripe key", /\b[sr]k_(?:test|live)_[A-Za-z0-9]{16,}/],
    ["a webhook secret", /\bwhsec_[A-Za-z0-9+/=]{20,}/],
    ["a secret given a value", /\b(?:BETTER_AUTH_SECRET|CONFIRMATION_KEY|CLOUDFLARE_API_TOKEN|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)\s*[=:]\s*["']?(?!replace-with|<)[A-Za-z0-9_-]{24,}/],
  ])("hold no %s", (_what, pattern) => {
    for (const [file, text] of Object.entries(sources)) expect(pattern.test(text), file).toBe(false);
  });

  it("never read the caller's Authorization header outside sign-in, so no user token can be passed on", () => {
    const reading = Object.entries(sources).filter(([file, text]) => file.startsWith("../src/") && /headers\.get\(\s*["']authorization["']/i.test(text));
    expect(reading.map(([file]) => file)).toEqual([]);
  });
});

describe("the running server", () => {
  let user: Awaited<ReturnType<typeof connectNewUser>>;
  beforeAll(async () => {
    user = await connectNewUser();
    await copyCompanyData("demo-harbor-supply", user.orgId);
  }, 60_000);
  afterAll(() => deleteCompanyData(user.orgId), 60_000);

  it("puts no token, key, connection string, email or order content in its logs or results", async () => {
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args))));
    const answers: string[] = [];
    const go = async (name: string, args: Record<string, unknown>) => {
      const body = await (await askMcp(user.accessToken, "tools/call", { name, arguments: args })).text();
      answers.push(body);
      return body;
    };
    const order = { order_ref: "SEC-1", customer_email: "aisha.khan@example.com", lines: [{ product: "Stapler", quantity: 1 }] };
    const question = await go("create_order", order);
    const confirmation = /"confirmation_token":"([^"\\]+)"/.exec(question)?.[1] ?? "";
    expect(confirmation.length).toBeGreaterThan(40);
    await go("create_order", { ...order, confirmation_token: `${confirmation}x` });
    await go("create_order", { ...order, customer_email: "nobody-here@example.com" });
    await go("invite_member", { email: "secret-guest@example.test" });
    await go("no_such_tool", { password: "hunter2hunter2" });
    await go("list_orders", {});
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    spies.forEach((spy) => spy.mockRestore());

    const logs = logged.join("\n");
    expect(logs).toContain("tool_call"); // the spies did catch the server's log lines
    for (const secret of [user.accessToken, env.BETTER_AUTH_SECRET, env.CONFIRMATION_KEY, env.HYPERDRIVE.connectionString]) {
      expect(logs.includes(secret)).toBe(false);
      expect(answers.join("\n").includes(secret)).toBe(false);
    }
    for (const privateText of [confirmation, "aisha.khan", "secret-guest", "nobody-here", "hunter2", "SEC-1", "Stapler"]) expect(logs.includes(privateText), privateText).toBe(false);
  }, 60_000);
});
