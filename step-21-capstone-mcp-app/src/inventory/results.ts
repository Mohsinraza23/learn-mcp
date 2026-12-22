import { z } from "zod";

// The shapes of the inventory tools' structured results (step 21). One Zod
// schema each: the tools use it as their outputSchema (so the SDK checks every
// answer), and the widgets parse tool results with the SAME schema, so a
// screen can never drift from what the server sends. Nothing here may import
// server-only code: the widgets bundle this file.
//
// Money is exact text with two decimals ("12.50") in the company's currency,
// never a float. Dates are YYYY-MM-DD, times ISO 8601 in UTC. No IDs of
// companies or users appear: "by_you" says whether the caller did something.

const money = z.string().regex(/^-?\d+\.\d{2}$/).describe("Exact amount with two decimals, in the company's currency.");
const time = z.string().describe("ISO 8601 time in UTC.");
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("A date, YYYY-MM-DD.");

export const PO_STATUSES = ["pending_approval", "approved", "rejected", "sent", "received", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
export const MOVEMENT_KINDS = ["receive", "sale", "adjust", "count", "write_off"] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];
export const REMINDER_KINDS = ["approval_overdue", "delivery_overdue"] as const;

export const stockItem = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  on_hand: z.number().int(),
  reorder_point: z.number().int(),
  reorder_qty: z.number().int(),
  unit_cost: money,
  supplier: z.string().nullable().describe("The preferred supplier's name, or null if none is set."),
  low: z.boolean().describe("True when on hand is at or below the reorder point."),
  suggested_qty: z.number().int().describe("How many to reorder now: the reorder quantity when low, else 0."),
});
export type StockItem = z.infer<typeof stockItem>;

export const listStockOutput = z.object({
  currency: z.string(),
  items: z.array(stockItem).describe("This page, ordered by SKU."),
  matching: z.number().int().describe("How many active products match the filters in all."),
  low_matching: z.number().int().describe("How many of those are at or below their reorder point."),
  nextCursor: z.string().nullable().describe("Pass as cursor, with the same filters, for the next page; null on the last page."),
});
export type ListStockOutput = z.infer<typeof listStockOutput>;

export const movement = z.object({
  at: time,
  kind: z.enum(MOVEMENT_KINDS),
  quantity_change: z.number().int(),
  reason: z.string().nullable(),
  po_number: z.string().nullable(),
  by_you: z.boolean(),
});

export const getProductOutput = z.object({
  currency: z.string(),
  product: stockItem.extend({
    active: z.boolean(),
    supplier_lead_time_days: z.number().int().nullable(),
  }),
  movements: z.array(movement).describe("The latest 10 movements, newest first."),
});

export const supplierRow = z.object({
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  lead_time_days: z.number().int(),
  payment_terms: z.string().nullable(),
  products: z.number().int().describe("Active products that name this supplier as preferred."),
});
export const listSuppliersOutput = z.object({
  suppliers: z.array(supplierRow),
  total: z.number().int(),
  truncated: z.boolean().describe("True if there are more suppliers than were returned (the first 100 by name)."),
});

export const kpisOutput = z.object({
  currency: z.string(),
  stock_value: money.describe("On hand times unit cost, over active products."),
  products: z.number().int(),
  low_stock: z.number().int(),
  stock_outs: z.number().int().describe("Active products with nothing on hand."),
  open_po_value: money.describe("Value of orders waiting for approval, approved or sent."),
  open_pos: z.number().int(),
  awaiting_approval: z.number().int(),
  oldest_awaiting_hours: z.number().int().nullable().describe("How long the oldest order has waited for approval, in whole hours; null if none waits."),
  late_deliveries: z.number().int().describe("Sent orders past their expected date."),
  open_reminders: z.number().int(),
  low_items: z.array(stockItem).describe("Up to 10 low items, emptiest first."),
});
export type KpisOutput = z.infer<typeof kpisOutput>;

export const reminder = z.object({ kind: z.enum(REMINDER_KINDS), since: time, times: z.number().int() });

export const poLine = z.object({
  line_no: z.number().int(),
  sku: z.string(),
  name: z.string(),
  quantity: z.number().int(),
  unit_cost: money,
  line_total: money,
});

export const purchaseOrder = z.object({
  po_number: z.string(),
  status: z.enum(PO_STATUSES),
  supplier: z.string(),
  supplier_lead_time_days: z.number().int(),
  currency: z.string(),
  lines: z.array(poLine),
  total: money,
  note: z.string().nullable(),
  submitted_at: time,
  submitted_by_you: z.boolean(),
  decided_at: time.nullable(),
  decided_by_you: z.boolean(),
  sent_at: time.nullable(),
  expected_on: day.nullable(),
  received_at: time.nullable(),
  cancelled_at: time.nullable(),
  end_reason: z.string().nullable().describe("Why it ended without a delivery, as a code (for example approval_expired)."),
  late: z.boolean().describe("Sent, and past its expected date."),
  reminders: z.array(reminder).describe("Open reminders on this order."),
});
export type PurchaseOrder = z.infer<typeof purchaseOrder>;

export const draftLine = poLine.omit({ line_no: true }).extend({
  on_hand: z.number().int(),
  available: z.boolean().describe("False if the product was deactivated since it was added; submit refuses until it is removed."),
});
export const draft = z.object({
  supplier: z.string().nullable(),
  currency: z.string(),
  lines: z.array(draftLine),
  total: money,
  empty: z.boolean(),
});
export type Draft = z.infer<typeof draft>;

// The PO card shows either a submitted order or the caller's draft.
export const poCardOutput = z.object({
  order: purchaseOrder.nullable(),
  draft: draft.nullable(),
});
export type PoCardOutput = z.infer<typeof poCardOutput>;

export const poSummary = z.object({
  po_number: z.string(),
  status: z.enum(PO_STATUSES),
  supplier: z.string(),
  total: money,
  lines: z.number().int(),
  submitted_at: time,
  submitted_by_you: z.boolean(),
  expected_on: day.nullable(),
  late: z.boolean(),
  open_reminders: z.number().int(),
});
export const listPurchaseOrdersOutput = z.object({
  currency: z.string(),
  orders: z.array(poSummary).describe("Newest first."),
  nextCursor: z.string().nullable(),
});

export const reorderFormOutput = z.object({
  currency: z.string(),
  items: z.array(stockItem).describe("Low items (at most 50), emptiest first, each with its suggested quantity."),
  suppliers: z.array(z.object({ name: z.string(), lead_time_days: z.number().int() })),
  draft,
});
export type ReorderFormOutput = z.infer<typeof reorderFormOutput>;

export const movementOutput = z.object({
  sku: z.string(),
  kind: z.enum(MOVEMENT_KINDS),
  quantity_change: z.number().int(),
  on_hand: z.number().int(),
  low: z.boolean(),
  replayed: z.boolean().describe("True if this request_ref was recorded before, so nothing new was recorded."),
});

export const settingsOutput = z.object({
  currency: z.string(),
  approval_reminder_hours: z.number().int(),
  delivery_grace_days: z.number().int(),
});
export type Settings = z.infer<typeof settingsOutput>;
