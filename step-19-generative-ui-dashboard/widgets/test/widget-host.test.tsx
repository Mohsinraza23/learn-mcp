// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateOrderOutput, GetSalesSummaryOutput, ListOrdersOutput, OpenOrderFormOutput } from "../../src/sales/results";
import { pick, readResult } from "../shared/useWidget";
import { listOrdersOutput } from "../../src/sales/results";
import { builtReport, runningReport } from "./report-status";

// The code between each widget and the chat app (step 17): what its buttons
// send, what it does with the answer, and what it shows when the answer is
// bad or never comes. The other widget tests render the views with made-up
// props, so nothing checked the wiring.
//
// The chat app is a stand-in here: it plays the MCP Apps host by pushing tool
// results in and answering callServerTool. How a real host draws the widget is
// for the manual pass (evals/MANUAL.md).

type Params = { name: string; arguments: Record<string, unknown> };
type Answer = { isError?: boolean; content?: { type: "text"; text: string }[]; structuredContent?: unknown };

const host = vi.hoisted(() => ({
  app: {} as Record<string, unknown> & { ontoolinput?: (p: unknown) => void; ontoolresult?: (r: unknown) => void; ontoolcancelled?: () => void },
  error: null as Error | null,
  calls: [] as { name: string; arguments: Record<string, unknown> }[],
  told: [] as string[],
  answer: (_: { name: string; arguments: Record<string, unknown> }): Promise<unknown> => Promise.reject(new Error("no answer set")),
}));
vi.mock("@modelcontextprotocol/ext-apps/react", () => ({
  useApp: ({ onAppCreated }: { onAppCreated: (app: unknown) => void }) => {
    if (!host.app.created) {
      host.app.created = true;
      onAppCreated(host.app);
    }
    return { app: host.error ? null : host.app, error: host.error };
  },
  useHostStyles: () => {},
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  vi.resetModules();
  document.body.innerHTML = '<div id="root"></div>';
  host.error = null;
  host.calls = [];
  host.told = [];
  host.app = {
    getHostContext: () => undefined,
    addEventListener: () => {},
    removeEventListener: () => {},
    callServerTool: (params: Params) => {
      host.calls.push(params);
      return host.answer(params);
    },
    updateModelContext: ({ content }: { content: { text: string }[] }) => {
      host.told.push(content[0]?.text ?? "");
      return Promise.resolve();
    },
  };
});
afterEach(() => vi.useRealTimers());

const text = () => document.body.textContent ?? "";
const button = (label: string | RegExp) => {
  const found = [...document.querySelectorAll("button")].find((b) => (typeof label === "string" ? b.textContent === label : label.test(b.textContent ?? "")));
  if (!found) throw new Error(`No button ${label}. The page says: ${text()}`);
  return found;
};
const press = (label: string | RegExp) => act(async () => button(label).click());
const start = (widget: () => Promise<unknown>) => act(async () => void (await widget()));
const push = (result: Answer, args: Record<string, unknown> = {}) =>
  act(async () => {
    host.app.ontoolinput?.({ arguments: args });
    host.app.ontoolresult?.(result);
  });
const ok = (structuredContent: unknown, said = "ok"): Answer => ({ content: [{ type: "text", text: said }], structuredContent });

function type(element: Element | null, value: string) {
  if (!element) throw new Error("No such field");
  // React listens for the native event, with the value set past its own setter.
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(element, value);
  element.dispatchEvent(new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
}

const page = (ref: string, nextCursor: string | null): ListOrdersOutput => ({
  orders: [{ order_ref: ref, sale_date: "2026-03-01", customer: "Aisha Khan", lines: 1, units: 2, total: "25.00" }],
  matching: { orders: 2, revenue: "50.00" },
  nextCursor,
});

describe("readResult: a tool's answer, checked before it is drawn", () => {
  it("passes good data on, repeats a tool's error, and refuses a shape it doesn't know", () => {
    expect(readResult(ok(page("HS-1", null)) as never, listOrdersOutput)).toEqual({ status: "ready", data: page("HS-1", null) });
    expect(readResult({ isError: true, content: [{ type: "text", text: "Forbidden (403)" }] } as never, listOrdersOutput)).toEqual({ status: "error", message: "Forbidden (403)" });
    expect(readResult({ isError: true, content: [] } as never, listOrdersOutput)).toMatchObject({ status: "error" });
    expect(readResult(ok({ orders: "all of them" }) as never, listOrdersOutput)).toMatchObject({ status: "error", message: expect.stringContaining("doesn't recognise") });
    expect(readResult({ content: [] } as never, listOrdersOutput)).toMatchObject({ status: "error" });
  });

  it("pick repeats only the arguments a button may send", () => {
    expect(pick({ from: "2026-01-01", orgId: "someone-else", limit: undefined }, ["from", "to", "limit"])).toEqual({ from: "2026-01-01" });
  });
});

describe("the states every widget shares", () => {
  const open = () => start(() => import("../orders-table/main"));

  it("waits, then says when the request was cancelled", async () => {
    await open();
    expect(text()).toContain("Loading orders");
    await act(async () => host.app.ontoolcancelled?.());
    expect(text()).toContain("cancelled");
  });

  it("shows the server's own message for an error", async () => {
    await open();
    await push({ isError: true, content: [{ type: "text", text: "Forbidden (403): ask an admin." }] });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Forbidden (403): ask an admin.");
  });

  it("points to the chat when it can't connect", async () => {
    host.error = new Error("no host");
    await open();
    expect(text()).toContain("couldn't connect to the chat");
  });
});

describe("orders table", () => {
  beforeEach(async () => {
    await start(() => import("../orders-table/main"));
    await push(ok(page("HS-1", "cursor-1")), { customer: "aisha", orgId: "never-sent-on" });
  });

  it("Show more sends the same filters and the cursor, and adds the page below", async () => {
    host.answer = () => Promise.resolve(ok(page("HS-2", null)));
    await press("Show more orders");
    expect(host.calls).toEqual([{ name: "list_orders", arguments: { customer: "aisha", cursor: "cursor-1" } }]);
    expect(text()).toContain("HS-1");
    expect(text()).toContain("HS-2");
    expect(document.querySelectorAll("button")).toHaveLength(0); // the last page
  });

  it("keeps the orders it has when the next page fails", async () => {
    host.answer = () => Promise.reject(new Error("offline"));
    await press("Show more orders");
    expect(text()).toContain("HS-1");
    expect(text()).toContain("Couldn't reach the server");
    button("Show more orders"); // still there, to try again
  });
});

describe("sales chart", () => {
  const chart = (group_by: string, title: string): GetSalesSummaryOutput => ({
    columns: [
      { name: "label", kind: "text", description: "" },
      { name: "revenue", kind: "money", description: "" },
    ],
    rows: [{ label: "March", revenue: "50.00" }],
    group_by,
    title,
    from: "2026-01-01",
    to: null,
    totals: { orders: 2, units: 4, revenue: "50.00" },
    truncated: false,
  });
  beforeEach(async () => {
    await start(() => import("../sales-chart/main"));
    await push(ok(chart("month", "Sales by month")), { group_by: "month", from: "2026-01-01" });
  });

  it("a group button keeps the range, redraws, and tells the model what is shown now", async () => {
    host.answer = () => Promise.resolve(ok(chart("product", "Sales by product")));
    await press(/product/i);
    expect(host.calls).toEqual([{ name: "get_sales_summary", arguments: { from: "2026-01-01", group_by: "product" } }]);
    expect(text()).toContain("Sales by product");
    expect(host.told).toEqual(["The user switched the sales chart to: Sales by product."]);
  });

  it("keeps the old chart, and tells the model nothing, when the switch fails", async () => {
    host.answer = () => Promise.resolve({ isError: true, content: [{ type: "text", text: "Try again in 10 seconds." }] });
    await press(/product/i);
    expect(text()).toContain("Sales by month");
    expect(text()).toContain("Try again in 10 seconds.");
    expect(host.told).toEqual([]);
  });
});

describe("order form", () => {
  const options: OpenOrderFormOutput = {
    customers: [{ name: "Aisha Khan", email: "aisha.khan@example.com" }],
    products: [{ name: "Stapler", list_price: "12.50" }],
    more_customers: false,
    more_products: false,
    today: "2026-12-14",
  };
  const saved: CreateOrderOutput = {
    order_ref: "HS-2001",
    sale_date: "2026-12-14",
    customer: "Aisha Khan",
    lines: [{ line_no: 1, product: "Stapler", quantity: 1, unit_price: "12.50", line_total: "12.50" }],
    total: "12.50",
  };
  const question = ok({ confirmation: { summary: "Create order HS-2001, total 12.50", confirmation_token: "sealed-token", expires_in_seconds: 300 } });
  const order = { order_ref: "HS-2001", customer_email: "aisha.khan@example.com", lines: [{ product: "Stapler", quantity: 1 }] };

  beforeEach(async () => {
    await start(() => import("../order-form/main"));
    await push(ok(options));
    await act(async () => {
      type(document.querySelector("input"), "HS-2001");
      const [customer, product] = document.querySelectorAll("select");
      type(customer ?? null, "aisha.khan@example.com");
      type(product ?? null, "Stapler");
    });
  });

  it("asks first: nothing is confirmed until the person presses Confirm, which sends the same order with the token", async () => {
    host.answer = () => Promise.resolve(question);
    await press("Create order");
    expect(host.calls).toEqual([{ name: "create_order", arguments: order }]);
    expect(text()).toContain("Create order HS-2001, total 12.50");
    expect(host.told).toEqual([]);

    host.answer = () => Promise.resolve(ok(saved, "Order HS-2001 saved."));
    await press("Confirm order");
    expect(host.calls[1]).toEqual({ name: "create_order", arguments: { ...order, confirmation_token: "sealed-token" } });
    expect(text()).toContain("Order HS-2001 created");
    expect(host.told).toEqual(["The user created an order with the order form: Order HS-2001 saved."]);
  });

  it("Go back sends nothing", async () => {
    host.answer = () => Promise.resolve(question);
    await press("Create order");
    await press("Go back");
    expect(host.calls).toHaveLength(1);
    button("Create order");
  });

  it("says nothing was saved when the server can't be reached", async () => {
    host.answer = () => Promise.reject(new Error("offline"));
    await press("Create order");
    expect(text()).toContain("nothing was saved");
    expect(host.told).toEqual([]);
  });
});

describe("report status", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await start(() => import("../task-status/main"));
  });

  it("checks again by itself while the report is built, and stops once it is", async () => {
    await push(ok(runningReport));
    host.answer = () => Promise.resolve(ok(builtReport("Stapler")));
    await act(async () => vi.advanceTimersByTimeAsync(4_100));
    expect(host.calls).toEqual([{ name: "get_report_status", arguments: { report_id: runningReport.report_id } }]);
    expect(text()).toContain("Stapler");
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(host.calls).toHaveLength(1);
  });

  it("stops asking after an error, and after about four minutes", async () => {
    await push(ok(runningReport));
    host.answer = () => Promise.reject(new Error("offline"));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(host.calls).toHaveLength(1);
    expect(text()).toContain("Couldn't reach the server");
  });

  it("never polls more than 60 times for a report that doesn't move", async () => {
    await push(ok(runningReport));
    // A real answer takes a moment, so the screen shows "checking" in between.
    host.answer = () => new Promise((resolve) => setTimeout(() => resolve(ok(runningReport)), 50));
    for (let i = 0; i < 70; i++) {
      await act(async () => vi.advanceTimersByTimeAsync(4_000));
      await act(async () => vi.advanceTimersByTimeAsync(60));
    }
    expect(host.calls).toHaveLength(60);
  });
});

describe("the two screens that only show", () => {
  it.each([
    ["key figures", () => import("../kpi-cards/main"), { from: "2026-07-01", to: "2026-07-31", previous: { from: "2026-06-01", to: "2026-06-30" }, unfinished: false, kpis: [{ name: "revenue", label: "Revenue", kind: "money", value: "120.00", previous: "74.25", change_percent: "61.6" }], target: null }, "▲ Up 61.6% from 74.25"],
    ["an answer", () => import("../answer/main"), { question: "average_order_value", title: "Average order value", from: null, to: null, columns: [{ name: "orders", kind: "integer", description: "" }], rows: [{ orders: 9 }], truncated: false }, "Orders9"],
  ])("%s: draws the result and calls nothing", async (_, open, data, shown) => {
    await start(open);
    await push(ok(data));
    expect(text()).toContain(shown);
    expect(host.calls).toEqual([]);
  });
});
