import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AnswerBusinessQuestionOutput, GetSalesKpisOutput, Table } from "../../src/sales/results";
import { Answer } from "../answer/Answer";
import { KpiCards } from "../kpi-cards/KpiCards";
import { BarChart, DataTable, Form, KpiCard, Report } from "../library";
import type { MyPlanOutput } from "../../src/billing/plans";
import { Plan } from "../plan/Plan";
import { runningReport } from "./report-status";

const html = (element: ReactElement) => renderToStaticMarkup(element);
const table: Table = {
  columns: [
    { name: "city", kind: "text", description: "City" },
    { name: "total_spent", kind: "money", description: "Spent" },
  ],
  rows: [{ city: "Karachi", total_spent: "10.00" }, { city: null, total_spent: "5.00" }],
};

describe("every component takes the same title, caption, busy and error", () => {
  const common = { title: "A title", caption: "A caption", busy: true, error: "It failed." };
  it.each<[string, ReactElement]>([
    ["KpiCard", <KpiCard {...common} data={{ value: "1.00" }} />],
    ["DataTable", <DataTable {...common} data={table} />],
    ["BarChart", <BarChart {...common} data={table} />],
    ["Form", <Form {...common} data={{ submitLabel: "Send", busyLabel: "Sending…", problem: null }} onSubmit={() => {}}>fields</Form>],
    ["Report", <Report {...common} data={{ ...runningReport, stopped: false }} />],
  ])("%s", (_, element) => {
    const page = html(element);
    expect(page).toContain(">A title</h");
    expect(page).toContain("A caption");
    expect(page).toContain('aria-busy="true"');
    expect(page.match(/role="alert"/g)).toHaveLength(1);
    expect(page).toContain("It failed.");
  });
});

describe("the parts", () => {
  it("KpiCard says the change in words, and says when there is none to make", () => {
    const card = (change_percent: string | null, previous: string | null) => html(<KpiCard title="Revenue" data={{ value: "1.00", previous, change_percent }} />);
    expect(card("61.6", "74.25")).toContain("▲ Up 61.6% from 74.25");
    expect(card("-50.0", "2.00")).toContain("▼ Down 50.0% from 2.00");
    expect(card("0.0", "1.00")).toContain("No change from 1.00");
    expect(card(null, "0.00")).toContain("No comparison (was 0.00)");
    expect(html(<KpiCard title="Revenue" data={{ value: null }} />)).toContain('<p class="figure">–</p>');
  });

  it("DataTable names its columns in plain words and lines numbers up on the right", () => {
    const page = html(<DataTable title="Cities" data={table} />);
    expect(page).toContain('class="num">Total spent</th>');
    expect(page).toContain('<td class="num">10.00</td>');
    expect(page).toContain('<td class="wrap">–</td>');
  });

  it("BarChart draws lengths against the biggest amount, and says when there is nothing", () => {
    const page = html(<BarChart title="Cities" data={table} />);
    expect(page).toContain("width:100%");
    expect(page).toContain("width:50%");
    expect(html(<BarChart title="Cities" data={{ ...table, rows: [] }} empty="No sales." />)).toContain("No sales.");
  });
});

const july: GetSalesKpisOutput = {
  from: "2026-07-01",
  to: "2026-07-31",
  previous: { from: "2026-06-01", to: "2026-06-30" },
  unfinished: false,
  kpis: [{ name: "orders", label: "Orders", kind: "integer", value: 1, previous: 2, change_percent: "-50.0" }],
  target: { monthly_target: "100.00", sold: "120.00", percent: 120, reached: true },
};

describe("key figures", () => {
  it("shows both periods, each change and the target, whose bar stops at full", () => {
    const page = html(<KpiCards data={july} />);
    expect(page).toContain("Compared with 2026-06-01 to 2026-06-30.");
    expect(page).toContain("▼ Down 50.0% from 2");
    expect(page).toContain("120%");
    expect(page).toContain("120.00 of 100.00, reached");
    expect(page).toContain("width:100%");
  });

  it("has no target card without a target, and says when the period isn't over", () => {
    const page = html(<KpiCards data={{ ...july, target: null, unfinished: true }} />);
    expect(page).not.toContain("Monthly target");
    expect(page).toContain("isn&#x27;t over yet");
  });
});

describe("the plan", () => {
  const plan: MyPlanOutput = {
    plan: "free",
    plan_name: "Free",
    usd_per_month: 0,
    period: "2026-12",
    resets_at: "2027-01-01T00:00:00Z",
    usage: [{ meter: "tool_calls", label: "tool calls", used: 300, limit: 300, left: 0, percent: 100 }],
    ends_at: null,
    can_change_plan: true,
    plans_url: "https://example.com/plans",
  };
  it("shows what is used, and a way to the plans page for an owner or admin only", () => {
    const page = html(<Plan data={plan} onOpenPlans={() => {}} />);
    expect(page).toContain("300 of 300");
    expect(page).toContain("Limit reached");
    expect(page).toContain("See plans in browser");
    expect(html(<Plan data={{ ...plan, can_change_plan: false }} onOpenPlans={() => {}} />)).not.toContain("See plans in browser");
  });
  it("asks for no payment: no price, no field and no form", () => {
    expect(html(<Plan data={plan} onOpenPlans={() => {}} />)).not.toMatch(/<input|<form|card number|\$/i);
  });
});

describe("a sales answer takes the shape that suits the question", () => {
  const answer = (question: string): AnswerBusinessQuestionOutput => ({ ...table, question, title: "An answer", from: null, to: null, truncated: true });
  it.each([
    ["revenue_summary", 'class="figure"'],
    ["revenue_by_city", 'class="bars"'],
    ["largest_orders", "<table>"],
    ["a_question_added_later", "<table>"],
  ])("%s", (question, part) => {
    const page = html(<Answer data={answer(question)} />);
    for (const shape of ['class="figure"', 'class="bars"', "<table>"]) expect(page.includes(shape), shape).toBe(shape === part);
    expect(page).toContain("Showing the first 2.");
  });
});
