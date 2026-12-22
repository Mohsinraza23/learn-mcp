import { describe, expect, it } from "vitest";
import { call, colleague, newCompany, ok, ref, stockUp, submitA4Order } from "./people";

// The core inventory tools, end to end through /mcp (step 21, instruction 4).

const LONG = 120_000;

describe("stock", () => {
  it("derives stock on hand from movements, and says what is low and how many to reorder", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    await ok(manager, "record_stock_movement", { sku: "a4-box", kind: "sale", quantity: 5, request_ref: ref() });

    const low = await ok(manager, "list_stock", { low_only: true });
    expect(low.structuredContent?.items.map((i: { sku: string }) => i.sku)).toEqual(["A4-BOX", "STAPLER"]);
    expect(low.structuredContent?.items[0]).toMatchObject({ on_hand: 7, reorder_point: 10, low: true, suggested_qty: 40, supplier: "Paper Co", unit_cost: "24.50" });
    expect(low.structuredContent).toMatchObject({ matching: 2, low_matching: 2, nextCursor: null, currency: "USD" });

    const product = await ok(manager, "get_product", { sku: "A4-BOX" });
    expect(product.structuredContent?.product).toMatchObject({ on_hand: 7, supplier_lead_time_days: 3, active: true });
    expect(product.structuredContent?.movements.map((m: { quantity_change: number }) => m.quantity_change)).toEqual([-5, 12]);
    expect(product.structuredContent?.movements[0]).toMatchObject({ kind: "sale", by_you: true });
  }, LONG);

  it("pages through stock by SKU with the same filters", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    const first = await ok(manager, "list_stock", { limit: 2 });
    expect(first.structuredContent?.items.map((i: { sku: string }) => i.sku)).toEqual(["A4-BOX", "PEN-BLK"]);
    expect(first.structuredContent?.nextCursor).toBe("PEN-BLK");
    const second = await ok(manager, "list_stock", { limit: 2, cursor: "PEN-BLK" });
    expect(second.structuredContent?.items.map((i: { sku: string }) => i.sku)).toEqual(["STAPLER"]);
    expect(second.structuredContent?.nextCursor).toBeNull();
    const searched = await ok(manager, "list_stock", { search: "pen" });
    expect(searched.structuredContent?.items.map((i: { sku: string }) => i.sku)).toEqual(["PEN-BLK"]);
    // LIKE wildcards in the search are literal.
    expect((await ok(manager, "list_stock", { search: "%" })).structuredContent?.matching).toBe(0);
  }, LONG);

  it("never lets stock go below zero, and records a retried movement once", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    const tooMany = await call(manager, "record_stock_movement", { sku: "STAPLER", kind: "sale", quantity: 2, request_ref: ref() });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0]?.text).toMatch(/Only 1 of STAPLER on hand/);

    const once = ref();
    const first = await ok(manager, "record_stock_movement", { sku: "PEN-BLK", kind: "sale", quantity: 10, request_ref: once });
    const again = await ok(manager, "record_stock_movement", { sku: "PEN-BLK", kind: "sale", quantity: 10, request_ref: once });
    expect(first.structuredContent).toMatchObject({ on_hand: 40, replayed: false });
    expect(again.structuredContent).toMatchObject({ on_hand: 40, replayed: true, quantity_change: -10 });

    const reused = await call(manager, "record_stock_movement", { sku: "A4-BOX", kind: "receive", quantity: 1, request_ref: once });
    expect(reused.content[0]?.text).toMatch(/already used for a different movement/);
  }, LONG);

  it("records a count as the difference from what the system has", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    const counted = await ok(manager, "record_stock_movement", { sku: "A4-BOX", kind: "count", quantity: 9, request_ref: ref() });
    expect(counted.structuredContent).toMatchObject({ quantity_change: -3, on_hand: 9, low: true });
    const same = await ok(manager, "record_stock_movement", { sku: "A4-BOX", kind: "count", quantity: 9, request_ref: ref() });
    expect(same.structuredContent).toMatchObject({ quantity_change: 0, on_hand: 9 });
  }, LONG);

  it("sums the key figures", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    const kpis = await ok(manager, "get_inventory_kpis");
    // 12 x 24.50 + 50 x 0.40 + 1 x 7.00
    expect(kpis.structuredContent).toMatchObject({ stock_value: "321.00", products: 3, low_stock: 1, stock_outs: 0, open_pos: 0, open_po_value: "0.00", awaiting_approval: 0, oldest_awaiting_hours: null });
    expect(kpis.structuredContent?.low_items.map((i: { sku: string }) => i.sku)).toEqual(["STAPLER"]);
  }, LONG);
});

describe("roles: staff and managers", () => {
  it("lets staff record sales and build orders, and refuses them manager actions", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    const staff = await colleague(manager, "member");
    await ok(staff, "record_stock_movement", { sku: "PEN-BLK", kind: "sale", quantity: 1, request_ref: ref() });

    for (const [tool, args] of [
      ["record_stock_movement", { sku: "PEN-BLK", kind: "write_off", quantity: 1, reason: "broken", request_ref: ref() }],
      ["upsert_product", { sku: "NEW-1", name: "New", unit_cost: "1.00" }],
      ["upsert_supplier", { name: "Sneaky Supplies" }],
      ["update_company_settings", { currency: "EUR" }],
    ] as const) {
      const refused = await call(staff, tool, args);
      expect(refused.isError, tool).toBe(true);
      expect(refused.content[0]?.text, tool).toMatch(/^Forbidden \(403\): only a manager/);
    }

    const number = await submitA4Order(staff);
    for (const [tool, args] of [
      ["decide_purchase_order", { po_number: number, decision: "approve" }],
      ["cancel_purchase_order", { po_number: number }],
    ] as const) {
      const refused = await call(staff, tool, args);
      expect(refused.content[0]?.text, tool).toMatch(/^Forbidden \(403\)/);
    }
  }, LONG);

  it("lets a manager write stock off, after confirming, with a reason", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    const noReason = await call(manager, "record_stock_movement", { sku: "PEN-BLK", kind: "write_off", quantity: 2, request_ref: ref() });
    expect(noReason.content[0]?.text).toMatch(/reason is required/);
    const written = await ok(manager, "record_stock_movement", { sku: "PEN-BLK", kind: "write_off", quantity: 2, reason: "ink leaked", request_ref: ref() });
    expect(written.structuredContent).toMatchObject({ quantity_change: -2, on_hand: 48 });
  }, LONG);

  it("keeps company settings per company, changed only by managers", async () => {
    const manager = await newCompany();
    expect((await ok(manager, "get_company_settings")).structuredContent).toEqual({ currency: "USD", approval_reminder_hours: 24, delivery_grace_days: 2 });
    await ok(manager, "update_company_settings", { currency: "PKR", approval_reminder_hours: 4 });
    expect((await ok(manager, "get_company_settings")).structuredContent).toEqual({ currency: "PKR", approval_reminder_hours: 4, delivery_grace_days: 2 });
  }, LONG);
});

describe("the purchase-order draft (extra 1: a Durable Object per user)", () => {
  it("builds a draft over several calls, prices it from the catalog, and submits it once", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    const staff = await colleague(manager, "member");

    await ok(staff, "add_to_po_draft", { lines: [{ sku: "A4-BOX", quantity: 20 }] });
    await ok(staff, "add_to_po_draft", { lines: [{ sku: "A4-BOX", quantity: 20 }, { sku: "PEN-BLK", quantity: 100 }], mode: "add" });
    const viewed = await ok(staff, "view_po_draft");
    expect(viewed.structuredContent?.draft).toMatchObject({ supplier: "Paper Co", total: "1020.00", empty: false });
    expect(viewed.structuredContent?.draft.lines.map((l: { sku: string; quantity: number }) => [l.sku, l.quantity])).toEqual([["A4-BOX", 40], ["PEN-BLK", 100]]);

    // One order goes to one supplier.
    const other = await call(staff, "add_to_po_draft", { lines: [{ sku: "STAPLER", quantity: 4 }] });
    expect(other.content[0]?.text).toMatch(/draft is for another supplier/);
    // Quantity 0 removes a line.
    await ok(staff, "add_to_po_draft", { lines: [{ sku: "PEN-BLK", quantity: 0 }] });

    // A price change before submitting is what the order uses.
    await ok(manager, "upsert_product", { sku: "A4-BOX", unit_cost: "25.00" });
    const submitted = await ok(staff, "submit_po_draft");
    expect(submitted.structuredContent?.order).toMatchObject({ po_number: "PO-00001", status: "pending_approval", supplier: "Paper Co", total: "1000.00", submitted_by_you: true });
    expect((await ok(staff, "view_po_draft")).structuredContent?.draft.empty).toBe(true);
    expect((await call(staff, "submit_po_draft")).content[0]?.text).toMatch(/draft is empty/);

    // A later price change doesn't touch the order: its price was agreed.
    await ok(manager, "upsert_product", { sku: "A4-BOX", unit_cost: "30.00" });
    expect((await ok(manager, "get_purchase_order", { po_number: "po-00001" })).structuredContent?.order.total).toBe("1000.00");
  }, LONG);

  it("keeps each person's draft their own, even in the same company", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    const anna = await colleague(manager, "member");
    const bilal = await colleague(manager, "member");
    await ok(anna, "add_to_po_draft", { lines: [{ sku: "A4-BOX", quantity: 5 }] });
    expect((await ok(bilal, "view_po_draft")).structuredContent?.draft.empty).toBe(true);
    expect((await ok(manager, "view_po_draft")).structuredContent?.draft.empty).toBe(true);
    expect((await ok(anna, "view_po_draft")).structuredContent?.draft.lines).toHaveLength(1);
  }, LONG);

  it("asks before clearing a draft", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    await ok(manager, "add_to_po_draft", { lines: [{ sku: "STAPLER", quantity: 4 }] });
    const cleared = await ok(manager, "clear_po_draft");
    expect(cleared.structuredContent?.draft.empty).toBe(true);
  }, LONG);

  it("opens the reorder form with the low items and the draft", async () => {
    const manager = await newCompany();
    await stockUp(manager);
    const form = await ok(manager, "open_reorder_form");
    expect(form.structuredContent?.items.map((i: { sku: string; suggested_qty: number }) => [i.sku, i.suggested_qty])).toEqual([["STAPLER", 4]]);
    expect(form.structuredContent?.suppliers.map((s: { name: string }) => s.name)).toEqual(["Office Hub", "Paper Co"]);
    expect(form.structuredContent?.draft.empty).toBe(true);
  }, LONG);
});

describe("strict inputs", () => {
  it("refuses an argument a tool doesn't have, such as a company ID", async () => {
    const manager = await newCompany();
    const refused = await call(manager, "list_stock", { org_id: "someone-else" });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toMatch(/org_id/);
  }, LONG);
});
