import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodBefore, singleMonth } from "../src/sales/kpis";
import type { GetSalesKpisOutput } from "../src/sales/results";
import { connectNewUser, mcpRequest } from "./helpers";
import { copyCompanyData, deleteCompanyData } from "./seed";

// get_sales_kpis (step 19), through the whole Worker with a real token. Alice's
// company is a copy of Harbor Street Supplies; its nine orders are listed at
// the top of orders.test.ts, and the numbers here are worked out from them.

type ToolResult = { isError?: boolean; content: { text: string }[]; structuredContent?: GetSalesKpisOutput };

let alice: Awaited<ReturnType<typeof connectNewUser>>;
let carol: Awaited<ReturnType<typeof connectNewUser>>;
beforeAll(async () => {
  [alice, carol] = [await connectNewUser(), await connectNewUser()];
  await copyCompanyData("demo-harbor-supply", alice.orgId);
}, 120_000);
afterAll(() => deleteCompanyData(alice.orgId), 60_000);

async function call(token: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const message = (await (await mcpRequest(token, "tools/call", { name, arguments: args })).json()) as { result?: ToolResult; error?: unknown };
  expect(message.error).toBeUndefined();
  return message.result as ToolResult;
}
const kpis = (token: string, from: string, to: string) => call(token, "get_sales_kpis", { from, to });

describe("which period it compares with", () => {
  it.each([
    ["a month: the month before, whatever its length", "2026-03-01", "2026-03-31", "2026-02-01", "2026-02-28"],
    ["January: last December", "2026-01-01", "2026-01-31", "2025-12-01", "2025-12-31"],
    ["a quarter: the quarter before", "2026-04-01", "2026-06-30", "2026-01-01", "2026-03-31"],
    ["a year: the year before", "2024-01-01", "2024-12-31", "2023-01-01", "2023-12-31"],
    ["a week: the seven days before", "2026-07-06", "2026-07-12", "2026-06-29", "2026-07-05"],
    ["one day: the day before", "2026-03-01", "2026-03-01", "2026-02-28", "2026-02-28"],
    ["part of a month: as many days before", "2026-07-01", "2026-07-10", "2026-06-21", "2026-06-30"],
  ])("%s", (_, from, to, previousFrom, previousTo) => {
    expect(periodBefore(from, to)).toEqual({ from: previousFrom, to: previousTo });
  });

  it("knows a single calendar month, which is when a monthly target applies", () => {
    expect(singleMonth("2026-02-01", "2026-02-28")).toBe("2026-02");
    for (const [from, to] of [["2026-02-01", "2026-02-27"], ["2026-01-01", "2026-02-28"], ["2026-02-02", "2026-02-28"]] as const) expect(singleMonth(from, to)).toBeNull();
  });
});

describe("the figures", () => {
  it("July beside June", async () => {
    const result = await kpis(alice.accessToken, "2026-07-01", "2026-07-31");
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    // July: HS-1009, 120.00. June: HS-1007 61.75 + HS-1008 12.50.
    expect(result.structuredContent?.kpis.map((k) => [k.name, k.value, k.previous, k.change_percent])).toEqual([
      ["revenue", "120.00", "74.25", "61.6"],
      ["orders", 1, 2, "-50.0"],
      ["units", 5, 4, "25.0"],
      ["average_order_value", "120.00", "37.13", "223.2"],
    ]);
    expect(result.structuredContent).toMatchObject({ previous: { from: "2026-06-01", to: "2026-06-30" }, unfinished: false, target: null });
    expect(result.content[0]?.text).toContain("- Revenue: 120.00 (before: 74.25, change 61.6%)");
  });

  it("shows the target for one month only", async () => {
    const saved = await call(alice.accessToken, "set_sales_target", { monthly_target: 125 });
    expect(saved.isError, saved.content[0]?.text).toBeFalsy();
    const july = await kpis(alice.accessToken, "2026-07-01", "2026-07-31");
    expect(july.structuredContent?.target).toEqual({ monthly_target: "125.00", sold: "120.00", percent: 96, reached: false });
    expect(july.content[0]?.text).toContain("120.00 of 125.00 (96%), not reached");
    expect((await kpis(alice.accessToken, "2026-06-01", "2026-07-31")).structuredContent?.target).toBeNull();
  });

  it("has no percentage when there was nothing before, and says when the period isn't over", async () => {
    const january = await kpis(alice.accessToken, "2026-01-01", "2026-01-31");
    expect(january.structuredContent?.kpis[0]).toMatchObject({ value: "89.50", previous: "0.00", change_percent: null });
    const open = await kpis(alice.accessToken, "2026-07-01", "2030-12-31");
    expect(open.structuredContent?.unfinished).toBe(true);
    expect(open.content[0]?.text).toContain("isn't over yet");
  });

  it("gives a company with no sales zeros, not an error", async () => {
    const none = await kpis(carol.accessToken, "2026-07-01", "2026-07-31");
    expect(none.structuredContent?.kpis.map((k) => k.value)).toEqual(["0.00", 0, 0, null]);
  });

  it("refuses bad input with a message that says how to fix it", async () => {
    for (const [args, hint] of [
      [{}, "from must be a date written as YYYY-MM-DD"],
      [{ from: "2026-07-01" }, "to must be a date written as YYYY-MM-DD"],
      [{ from: "2026-07-31", to: "2026-07-01" }, "from must be on or before to."],
      [{ from: "2026-02-30", to: "2026-03-31" }, "from is not a real calendar date."],
      [{ from: "2000-01-01", to: "2026-12-31" }, "The range can be at most 3660 days"],
      [{ from: "2026-07-01", to: "2026-07-31", org_id: carol.orgId }, "Unknown argument(s): org_id"],
    ] as const) {
      const result = await call(alice.accessToken, "get_sales_kpis", args);
      expect(result.isError, hint).toBe(true);
      expect(result.content[0]?.text).toContain(hint);
    }
  });
});
