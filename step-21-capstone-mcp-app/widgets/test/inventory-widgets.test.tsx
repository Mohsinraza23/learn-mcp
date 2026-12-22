import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Draft, KpisOutput, ListStockOutput, PurchaseOrder, ReorderFormOutput, StockItem } from "../../src/inventory/results";
import { KpiDashboard } from "../kpi-dashboard/KpiDashboard";
import { DraftCard, OrderCard, PoCard } from "../po-card/PoCard";
import { ReorderForm } from "../reorder-form/ReorderForm";
import { StockTable } from "../stock-table/StockTable";

// The four Stockroom Inventory screens (step 21), rendered to HTML in Node:
// what each one says, that status is said in words (not colour alone), that
// a button appears only when there is a host to call through, and that names
// typed by people stay text.

const item = (over: Partial<StockItem> = {}): StockItem => ({
  sku: "A4-BOX", name: "A4 paper", unit: "box", on_hand: 7, reorder_point: 10, reorder_qty: 40, unit_cost: "24.50", supplier: "Paper Co", low: true, suggested_qty: 40, ...over,
});
const stock = (items: StockItem[], nextCursor: string | null = null): ListStockOutput => ({ currency: "USD", items, matching: items.length, low_matching: items.filter((i) => i.low).length, nextCursor });
const order = (over: Partial<PurchaseOrder> = {}): PurchaseOrder => ({
  po_number: "PO-00001", status: "sent", supplier: "Paper Co", supplier_lead_time_days: 3, currency: "USD",
  lines: [{ line_no: 1, sku: "A4-BOX", name: "A4 paper", quantity: 40, unit_cost: "24.50", line_total: "980.00" }],
  total: "980.00", note: null, submitted_at: "2026-12-20T10:00:00Z", submitted_by_you: true, decided_at: "2026-12-20T11:00:00Z", decided_by_you: false,
  sent_at: "2026-12-20T11:00:01Z", expected_on: "2026-12-23", received_at: null, cancelled_at: null, end_reason: null, late: false, reminders: [], ...over,
});
const draft = (over: Partial<Draft> = {}): Draft => ({
  supplier: "Paper Co", currency: "USD", total: "980.00", empty: false,
  lines: [{ sku: "A4-BOX", name: "A4 paper", quantity: 40, unit_cost: "24.50", line_total: "980.00", on_hand: 7, available: true }], ...over,
});
const kpis: KpisOutput = {
  currency: "PKR", stock_value: "321.00", products: 3, low_stock: 1, stock_outs: 0, open_po_value: "980.00", open_pos: 1, awaiting_approval: 1,
  oldest_awaiting_hours: 5, late_deliveries: 0, open_reminders: 2, low_items: [item({ sku: "STAPLER", name: "Stapler", on_hand: 1, reorder_point: 2, suggested_qty: 4 })],
};
const form = (items: StockItem[], d: Draft = draft({ empty: true, lines: [], supplier: null, total: "0.00" })): ReorderFormOutput => ({
  currency: "USD", items, suppliers: [{ name: "Office Hub", lead_time_days: 5 }, { name: "Paper Co", lead_time_days: 3 }], draft: d,
});

describe("stock table", () => {
  it("says low and out of stock in words, and how many to reorder", () => {
    const html = renderToStaticMarkup(<StockTable data={stock([item(), item({ sku: "PEN", on_hand: 0, suggested_qty: 100 }), item({ sku: "OK-1", on_hand: 50, low: false, suggested_qty: 0 })])} />);
    expect(html).toContain("Low: reorder 40");
    expect(html).toContain("Out of stock");
    expect(html).toContain(">OK<");
    expect(html).toContain('role="progressbar"');
  });
  it("offers Show more only with a next page and a host", () => {
    expect(renderToStaticMarkup(<StockTable data={stock([item()], "A4-BOX")} onLoadMore={() => {}} />)).toContain("Show more");
    expect(renderToStaticMarkup(<StockTable data={stock([item()], "A4-BOX")} />)).not.toContain("Show more");
    expect(renderToStaticMarkup(<StockTable data={stock([item()])} onLoadMore={() => {}} />)).not.toContain("Show more");
  });
});

describe("KPI dashboard", () => {
  it("shows the figures as sent, with the currency, and the emptiest items", () => {
    const html = renderToStaticMarkup(<KpiDashboard data={kpis} />);
    for (const text of ["321.00", "Amounts in PKR", "Oldest waiting 5 h", "Open reminders", "STAPLER"]) expect(html).toContain(text);
  });
});

describe("PO card", () => {
  it("shows the order's progress in words", () => {
    const html = renderToStaticMarkup(<OrderCard order={order({ reminders: [{ kind: "delivery_overdue", since: "2026-12-26T00:00:00Z", times: 2 }], late: true })} />);
    expect(html).toContain("✓ Submitted");
    expect(html).toContain("✓ Sent");
    expect(html).toContain("○ Received (not yet)");
    expect(html).toContain("LATE");
    expect(html).toContain("delivery overdue (×2");
    expect(html).toContain("980.00");
  });
  it("shows a cancelled order's reason", () => {
    expect(renderToStaticMarkup(<OrderCard order={order({ status: "cancelled", sent_at: null, cancelled_at: "2026-12-21T00:00:00Z", end_reason: "approval_expired" })} />)).toContain("approval expired");
  });
  it("offers to submit a draft only with a host and when every line can still be ordered", () => {
    expect(renderToStaticMarkup(<DraftCard draft={draft()} onSubmit={() => {}} />)).toContain("Submit for approval");
    expect(renderToStaticMarkup(<DraftCard draft={draft()} />)).not.toContain("Submit for approval");
    const blocked = renderToStaticMarkup(<DraftCard draft={draft({ lines: [{ ...draft().lines[0]!, available: false }] })} onSubmit={() => {}} />);
    expect(blocked).not.toContain("Submit for approval");
    expect(blocked).toContain("no longer available");
    expect(renderToStaticMarkup(<PoCard data={{ order: null, draft: draft({ empty: true, lines: [] }) }} />)).toContain("Your draft is empty");
  });
});

describe("reorder form", () => {
  it("starts with the suggested quantities for the first low item's supplier", () => {
    const html = renderToStaticMarkup(<ReorderForm data={form([item(), item({ sku: "STAPLER", supplier: "Office Hub", suggested_qty: 4 })])} onAdd={async () => ({ ok: false, message: "" })} />);
    expect(html).toContain('value="40"');
    expect(html).toContain("A4-BOX");
    expect(html).not.toContain("STAPLER</td>");
    expect(html).toContain("Add to draft");
  });
  it("locks the supplier while the draft has lines", () => {
    const html = renderToStaticMarkup(<ReorderForm data={form([item()], draft())} />);
    expect(html).toMatch(/<select[^>]*disabled/);
    expect(html).toContain("Your draft is for Paper Co");
  });
  it("says so when nothing is low and the draft is empty", () => {
    expect(renderToStaticMarkup(<ReorderForm data={form([])} />)).toContain("Nothing is low right now");
  });
});

const HOSTILE = [`<img src=x onerror=alert(1)>`, `<script>alert("x")</script>`, `"><svg onload=alert(1)>`];

describe.each(HOSTILE)("a name of %s stays text", (name) => {
  const expectInert = (html: string) => {
    expect(html).not.toMatch(/<img\b|<script\b|<svg\b/i);
    for (const tag of html.match(/<[a-z][^>]*>/gi) ?? []) expect(tag.replace(/"[^"]*"/g, '""'), tag).not.toMatch(/\son[a-z]+\s*=/i);
  };
  it("in every screen", () => {
    expectInert(renderToStaticMarkup(<StockTable data={stock([item({ name, supplier: name })])} />));
    expectInert(renderToStaticMarkup(<KpiDashboard data={{ ...kpis, low_items: [item({ name, supplier: name })] }} />));
    expectInert(renderToStaticMarkup(<OrderCard order={order({ supplier: name, note: name, lines: [{ ...order().lines[0]!, name }] })} />));
    expectInert(renderToStaticMarkup(<ReorderForm data={form([item({ name, supplier: name })], draft({ supplier: name }))} />));
  });
});
