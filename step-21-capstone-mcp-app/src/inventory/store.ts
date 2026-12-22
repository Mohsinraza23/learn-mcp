import type { Query } from "../db";
import type { Draft, KpisOutput, ListStockOutput, MovementKind, PoStatus, PurchaseOrder, Settings, StockItem } from "./results";

// Every SQL statement of Stockroom Inventory (step 21). Each function takes
// the `query` of one transaction that src/db.ts opened for the caller's
// company, so row-level security already limits every statement to that
// company. The org_id in each WHERE is for the indexes and for the reader;
// isolation does not depend on it.
//
// Functions return plain results; refusals are values ({ ok: false, reason })
// so a tool can say exactly what went wrong, and nothing is thrown for a
// mistake the user can fix.

// ---- Small helpers -----------------------------------------------------------

// Times and dates as text, so no JavaScript Date (and no time zone) is involved.
const iso = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
const ymd = (column: string) => `to_char(${column}, 'YYYY-MM-DD')`;

// Text for ILIKE, with its own wildcards made literal.
const likeText = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const DEFAULT_SETTINGS: Settings = { currency: "USD", approval_reminder_hours: 24, delivery_grace_days: 2 };

export async function readSettings(query: Query, orgId: string): Promise<Settings> {
  const [row] = await query<Settings>(
    "SELECT currency, approval_reminder_hours, delivery_grace_days FROM company_settings WHERE org_id = $1",
    [orgId],
  );
  return row ?? DEFAULT_SETTINGS;
}

export async function updateSettings(query: Query, orgId: string, change: Partial<Settings>): Promise<Settings> {
  const [row] = await query<Settings>(
    `INSERT INTO company_settings (org_id, currency, approval_reminder_hours, delivery_grace_days)
     VALUES ($1, COALESCE($2, 'USD'), COALESCE($3, 24), COALESCE($4, 2))
     ON CONFLICT (org_id) DO UPDATE SET
       currency = COALESCE($2, company_settings.currency),
       approval_reminder_hours = COALESCE($3, company_settings.approval_reminder_hours),
       delivery_grace_days = COALESCE($4, company_settings.delivery_grace_days),
       updated_at = now()
     RETURNING currency, approval_reminder_hours, delivery_grace_days`,
    [orgId, change.currency ?? null, change.approval_reminder_hours ?? null, change.delivery_grace_days ?? null],
  );
  if (!row) throw new Error("Saving the settings returned no row.");
  return row;
}

// ---- Stock -------------------------------------------------------------------

// One stock row as the tools show it. "Low" and the suggested quantity are
// worked out here, in one place, so every tool and screen agrees.
const STOCK_COLUMNS = `
  s.sku, s.name, s.unit, s.on_hand, s.reorder_point, s.reorder_qty, s.unit_cost::text AS unit_cost,
  sup.name AS supplier,
  (s.on_hand <= s.reorder_point) AS low,
  CASE WHEN s.on_hand <= s.reorder_point THEN s.reorder_qty ELSE 0 END AS suggested_qty`;
const STOCK_FROM = `
  stock_levels AS s
  LEFT JOIN suppliers AS sup ON sup.org_id = s.org_id AND sup.supplier_id = s.preferred_supplier_id`;

export interface StockFilters {
  text: string | null;
  supplier: string | null;
  lowOnly: boolean;
}

export async function listStock(
  query: Query,
  orgId: string,
  filters: StockFilters,
  page: { limit: number; cursor: string | null },
): Promise<Omit<ListStockOutput, "currency">> {
  const where = `s.org_id = $1 AND s.active
    AND ($2::text IS NULL OR s.sku ILIKE $2 OR s.name ILIKE $2)
    AND ($3::text IS NULL OR lower(sup.name) = lower($3))
    AND (NOT $4::boolean OR s.on_hand <= s.reorder_point)`;
  const values = [orgId, filters.text ? likeText(filters.text) : null, filters.supplier, filters.lowOnly];
  const items = await query<StockItem>(
    `SELECT ${STOCK_COLUMNS} FROM ${STOCK_FROM}
      WHERE ${where} AND ($5::text IS NULL OR s.sku > $5)
      ORDER BY s.sku LIMIT $6`,
    [...values, page.cursor, page.limit + 1],
  );
  const [counts] = await query<{ matching: number; low_matching: number }>(
    `SELECT count(*)::int AS matching, (count(*) FILTER (WHERE s.on_hand <= s.reorder_point))::int AS low_matching
       FROM ${STOCK_FROM} WHERE ${where}`,
    values,
  );
  const more = items.length > page.limit;
  const shown = items.slice(0, page.limit);
  return {
    items: shown,
    matching: counts?.matching ?? 0,
    low_matching: counts?.low_matching ?? 0,
    nextCursor: more ? (shown.at(-1)?.sku ?? null) : null,
  };
}

export async function getProduct(query: Query, orgId: string, userId: string, sku: string) {
  const [product] = await query<StockItem & { active: boolean; supplier_lead_time_days: number | null }>(
    `SELECT ${STOCK_COLUMNS}, s.active, sup.lead_time_days AS supplier_lead_time_days
       FROM ${STOCK_FROM} WHERE s.org_id = $1 AND s.sku = $2`,
    [orgId, sku],
  );
  if (!product) return null;
  const movements = await query<{ at: string; kind: MovementKind; quantity_change: number; reason: string | null; po_number: string | null; by_you: boolean }>(
    `SELECT ${iso("m.created_at")} AS at, m.kind, m.quantity_change, m.reason, po.po_number, (m.created_by = $3) AS by_you
       FROM stock_movements AS m
       JOIN products AS p ON p.org_id = m.org_id AND p.product_id = m.product_id
       LEFT JOIN purchase_orders AS po ON po.org_id = m.org_id AND po.po_id = m.po_id
      WHERE m.org_id = $1 AND p.sku = $2
      ORDER BY m.created_at DESC, m.movement_id DESC LIMIT 10`,
    [orgId, sku, userId],
  );
  return { product, movements };
}

export type MovementResult =
  | { ok: true; sku: string; kind: MovementKind; quantity_change: number; on_hand: number; low: boolean; replayed: boolean }
  | { ok: false; reason: "unknown_sku" | "inactive" | "ref_reused" }
  | { ok: false; reason: "not_enough"; on_hand: number };

// Records one movement. The product row is locked (FOR UPDATE) first, so two
// sales of the last box at the same moment are taken one after the other and
// the second sees the stock the first left: stock never goes below zero.
export async function recordMovement(
  query: Query,
  orgId: string,
  userId: string,
  input: { sku: string; kind: MovementKind; quantity: number; reason: string | null; requestRef: string },
): Promise<MovementResult> {
  const replay = await findMovement(query, orgId, input.requestRef);
  if (replay) return replay.sku === input.sku && replay.kind === input.kind ? { ok: true, ...(await afterMovement(query, orgId, replay)), replayed: true } : { ok: false, reason: "ref_reused" };

  const [product] = await query<{ product_id: string; active: boolean }>(
    "SELECT product_id, active FROM products WHERE org_id = $1 AND sku = $2 FOR UPDATE",
    [orgId, input.sku],
  );
  if (!product) return { ok: false, reason: "unknown_sku" };
  if (!product.active) return { ok: false, reason: "inactive" };
  const onHand = await onHandOf(query, orgId, product.product_id);

  const change =
    input.kind === "receive" ? input.quantity
    : input.kind === "sale" || input.kind === "write_off" ? -input.quantity
    : input.kind === "count" ? input.quantity - onHand
    : input.quantity;
  // A count that matches what the system already has: nothing to record.
  if (change === 0) return { ok: true, sku: input.sku, kind: input.kind, quantity_change: 0, on_hand: onHand, low: await isLow(query, orgId, input.sku, onHand), replayed: false };
  if (onHand + change < 0) return { ok: false, reason: "not_enough", on_hand: onHand };

  const inserted = await query<{ movement_id: string }>(
    `INSERT INTO stock_movements (org_id, product_id, quantity_change, kind, reason, created_by, request_ref)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (org_id, request_ref) DO NOTHING RETURNING movement_id`,
    [orgId, product.product_id, change, input.kind, input.reason, userId, input.requestRef],
  );
  if (inserted.length === 0) return recordMovement(query, orgId, userId, input);
  const after = onHand + change;
  return { ok: true, sku: input.sku, kind: input.kind, quantity_change: change, on_hand: after, low: await isLow(query, orgId, input.sku, after), replayed: false };
}

async function findMovement(query: Query, orgId: string, requestRef: string) {
  const [row] = await query<{ sku: string; kind: MovementKind; quantity_change: number; product_id: string }>(
    `SELECT p.sku, m.kind, m.quantity_change, m.product_id FROM stock_movements AS m
       JOIN products AS p ON p.org_id = m.org_id AND p.product_id = m.product_id
      WHERE m.org_id = $1 AND m.request_ref = $2`,
    [orgId, requestRef],
  );
  return row ?? null;
}

async function afterMovement(query: Query, orgId: string, row: { sku: string; kind: MovementKind; quantity_change: number; product_id: string }) {
  const onHand = await onHandOf(query, orgId, row.product_id);
  return { sku: row.sku, kind: row.kind, quantity_change: row.quantity_change, on_hand: onHand, low: await isLow(query, orgId, row.sku, onHand) };
}

async function onHandOf(query: Query, orgId: string, productId: string): Promise<number> {
  const [row] = await query<{ on_hand: number }>(
    "SELECT COALESCE(sum(quantity_change), 0)::int AS on_hand FROM stock_movements WHERE org_id = $1 AND product_id = $2",
    [orgId, productId],
  );
  return row?.on_hand ?? 0;
}

async function isLow(query: Query, orgId: string, sku: string, onHand: number): Promise<boolean> {
  const [row] = await query<{ reorder_point: number }>("SELECT reorder_point FROM products WHERE org_id = $1 AND sku = $2", [orgId, sku]);
  return row !== undefined && onHand <= row.reorder_point;
}

// ---- Catalog (managers) --------------------------------------------------------

export interface ProductChange {
  sku: string;
  name?: string;
  unit?: string;
  unit_cost?: string;
  reorder_point?: number;
  reorder_qty?: number;
  // A supplier's name; null removes the preferred supplier; undefined keeps it.
  supplier?: string | null;
  active?: boolean;
}

export type UpsertProductResult = { ok: true; created: boolean; product: StockItem } | { ok: false; reason: "unknown_supplier" | "needs_name_and_cost" };

export async function upsertProduct(query: Query, orgId: string, change: ProductChange): Promise<UpsertProductResult> {
  let supplierId: string | null | undefined;
  if (typeof change.supplier === "string") {
    supplierId = await supplierIdByName(query, orgId, change.supplier);
    if (!supplierId) return { ok: false, reason: "unknown_supplier" };
  } else {
    supplierId = change.supplier;
  }
  const [existing] = await query<{ product_id: string }>("SELECT product_id FROM products WHERE org_id = $1 AND sku = $2 FOR UPDATE", [orgId, change.sku]);
  if (!existing) {
    if (change.name === undefined || change.unit_cost === undefined) return { ok: false, reason: "needs_name_and_cost" };
    await query(
      `INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id, active)
       VALUES ($1, $2, $3, COALESCE($4, 'each'), $5, COALESCE($6, 0), COALESCE($7, 1), $8, COALESCE($9, true))`,
      [orgId, change.sku, change.name, change.unit ?? null, change.unit_cost, change.reorder_point ?? null, change.reorder_qty ?? null, supplierId ?? null, change.active ?? null],
    );
  } else {
    await query(
      `UPDATE products SET
         name = COALESCE($3, name), unit = COALESCE($4, unit), unit_cost = COALESCE($5, unit_cost),
         reorder_point = COALESCE($6, reorder_point), reorder_qty = COALESCE($7, reorder_qty),
         preferred_supplier_id = CASE WHEN $8::boolean THEN $9::uuid ELSE preferred_supplier_id END,
         active = COALESCE($10, active), updated_at = now()
       WHERE org_id = $1 AND product_id = $2`,
      [orgId, existing.product_id, change.name ?? null, change.unit ?? null, change.unit_cost ?? null, change.reorder_point ?? null, change.reorder_qty ?? null, supplierId !== undefined, supplierId ?? null, change.active ?? null],
    );
  }
  const [product] = await query<StockItem>(`SELECT ${STOCK_COLUMNS} FROM ${STOCK_FROM} WHERE s.org_id = $1 AND s.sku = $2`, [orgId, change.sku]);
  if (!product) throw new Error("The product was saved but can't be read back.");
  return { ok: true, created: !existing, product };
}

export interface SupplierChange {
  name: string;
  email?: string | null;
  phone?: string | null;
  lead_time_days?: number;
  payment_terms?: string | null;
}

export async function upsertSupplier(query: Query, orgId: string, change: SupplierChange): Promise<{ created: boolean; name: string }> {
  // Found by name whatever its case; a new supplier keeps the case given.
  const [row] = await query<{ created: boolean; name: string }>(
    `INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, payment_terms)
     VALUES ($1, $2, $3, $4, COALESCE($5, 7), $6)
     ON CONFLICT (org_id, lower(name)) DO UPDATE SET
       email = CASE WHEN $7::boolean THEN EXCLUDED.email ELSE suppliers.email END,
       phone = CASE WHEN $8::boolean THEN EXCLUDED.phone ELSE suppliers.phone END,
       lead_time_days = COALESCE($5, suppliers.lead_time_days),
       payment_terms = CASE WHEN $9::boolean THEN EXCLUDED.payment_terms ELSE suppliers.payment_terms END,
       updated_at = now()
     RETURNING (xmax = 0) AS created, name`,
    [orgId, change.name, change.email ?? null, change.phone ?? null, change.lead_time_days ?? null, change.payment_terms ?? null, change.email !== undefined, change.phone !== undefined, change.payment_terms !== undefined],
  );
  if (!row) throw new Error("Saving the supplier returned no row.");
  return row;
}

async function supplierIdByName(query: Query, orgId: string, name: string): Promise<string | null> {
  const [row] = await query<{ supplier_id: string }>("SELECT supplier_id FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, name]);
  return row?.supplier_id ?? null;
}

export async function listSuppliers(query: Query, orgId: string) {
  const suppliers = await query<{ name: string; email: string | null; phone: string | null; lead_time_days: number; payment_terms: string | null; products: number }>(
    `SELECT sup.name, sup.email, sup.phone, sup.lead_time_days, sup.payment_terms,
            (SELECT count(*)::int FROM products AS p WHERE p.org_id = sup.org_id AND p.preferred_supplier_id = sup.supplier_id AND p.active) AS products
       FROM suppliers AS sup WHERE sup.org_id = $1 ORDER BY lower(sup.name) LIMIT 101`,
    [orgId],
  );
  const [count] = await query<{ total: number }>("SELECT count(*)::int AS total FROM suppliers WHERE org_id = $1", [orgId]);
  return { suppliers: suppliers.slice(0, 100), total: count?.total ?? 0, truncated: suppliers.length > 100 };
}

// ---- Key figures -----------------------------------------------------------------

export async function readKpis(query: Query, orgId: string): Promise<Omit<KpisOutput, "currency">> {
  const [row] = await query<Omit<KpisOutput, "currency" | "low_items">>(
    `WITH s AS (SELECT * FROM stock_levels WHERE org_id = $1 AND active),
          po AS (
            SELECT p.status, p.submitted_at, p.expected_on,
                   (SELECT COALESCE(sum(l.quantity * l.unit_cost), 0) FROM purchase_order_lines AS l
                     WHERE l.org_id = p.org_id AND l.po_id = p.po_id) AS total
              FROM purchase_orders AS p
             WHERE p.org_id = $1 AND p.status IN ('pending_approval', 'approved', 'sent'))
     SELECT
       (SELECT COALESCE(sum(on_hand * unit_cost) FILTER (WHERE on_hand > 0), 0)::numeric(14,2)::text FROM s) AS stock_value,
       (SELECT count(*)::int FROM s) AS products,
       (SELECT count(*)::int FROM s WHERE on_hand <= reorder_point) AS low_stock,
       (SELECT count(*)::int FROM s WHERE on_hand <= 0) AS stock_outs,
       (SELECT COALESCE(sum(total), 0)::numeric(14,2)::text FROM po) AS open_po_value,
       (SELECT count(*)::int FROM po) AS open_pos,
       (SELECT count(*)::int FROM po WHERE status = 'pending_approval') AS awaiting_approval,
       (SELECT floor(extract(epoch FROM now() - min(submitted_at)) / 3600)::int FROM po WHERE status = 'pending_approval') AS oldest_awaiting_hours,
       (SELECT count(*)::int FROM po WHERE status = 'sent' AND expected_on < current_date) AS late_deliveries,
       (SELECT count(*)::int FROM po_reminders WHERE org_id = $1 AND resolved_at IS NULL) AS open_reminders`,
    [orgId],
  );
  if (!row) throw new Error("The key figures query returned no row.");
  return { ...row, low_items: await lowItems(query, orgId, 10) };
}

// Low items, emptiest first (on hand as a share of the reorder point).
export function lowItems(query: Query, orgId: string, limit: number): Promise<StockItem[]> {
  return query<StockItem>(
    `SELECT ${STOCK_COLUMNS} FROM ${STOCK_FROM}
      WHERE s.org_id = $1 AND s.active AND s.on_hand <= s.reorder_point
      ORDER BY s.on_hand::numeric / GREATEST(s.reorder_point, 1), s.sku LIMIT $2`,
    [orgId, limit],
  );
}

export function supplierChoices(query: Query, orgId: string) {
  return query<{ name: string; lead_time_days: number }>("SELECT name, lead_time_days FROM suppliers WHERE org_id = $1 ORDER BY lower(name) LIMIT 100", [orgId]);
}

// ---- The draft (its lines live in the user's Durable Object) ----------------------

export interface RawDraft {
  supplierId: string | null;
  lines: { sku: string; quantity: number }[];
}

// Products for a change to the draft: whether each SKU exists and is active,
// and its preferred supplier.
export async function productsForDraft(query: Query, orgId: string, skus: string[]) {
  return query<{ sku: string; active: boolean; supplier_id: string | null }>(
    "SELECT sku, active, preferred_supplier_id AS supplier_id FROM products WHERE org_id = $1 AND sku = ANY($2::text[])",
    [orgId, skus],
  );
}

export async function supplierByName(query: Query, orgId: string, name: string) {
  const [row] = await query<{ supplier_id: string; name: string }>("SELECT supplier_id, name FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, name]);
  return row ?? null;
}

// The draft as the PO card shows it, with today's names, costs and stock:
// the Durable Object keeps only SKUs and quantities, so a price change made
// after a line was added is what the order will use.
export async function renderDraft(query: Query, orgId: string, raw: RawDraft, currency: string): Promise<Draft> {
  const skus = raw.lines.map((line) => line.sku);
  const products = skus.length === 0 ? [] : await query<{ sku: string; name: string; unit_cost: string; on_hand: number; active: boolean }>(
    "SELECT sku, name, unit_cost::text AS unit_cost, on_hand, active FROM stock_levels WHERE org_id = $1 AND sku = ANY($2::text[])",
    [orgId, skus],
  );
  const bySku = new Map(products.map((p) => [p.sku, p]));
  const [supplier] = raw.supplierId ? await query<{ name: string }>("SELECT name FROM suppliers WHERE org_id = $1 AND supplier_id = $2", [orgId, raw.supplierId]) : [];
  let cents = 0;
  const lines = raw.lines.map(({ sku, quantity }) => {
    const product = bySku.get(sku);
    const unitCents = product ? toCents(product.unit_cost) : 0;
    if (product?.active) cents += unitCents * quantity;
    return {
      sku,
      name: product?.name ?? "(no longer in the catalog)",
      quantity,
      unit_cost: fromCents(unitCents),
      line_total: fromCents(unitCents * quantity),
      on_hand: product?.on_hand ?? 0,
      available: product?.active === true,
    };
  });
  return { supplier: supplier?.name ?? null, currency, lines, total: fromCents(cents), empty: lines.length === 0 };
}

const toCents = (money: string) => Math.round(Number(money) * 100);
const fromCents = (cents: number) => (cents / 100).toFixed(2);

export type SubmitResult =
  | { ok: true; poId: string; poNumber: string; replayed: boolean }
  | { ok: false; reason: "empty" | "no_supplier" | "unknown_supplier" }
  | { ok: false; reason: "unavailable"; skus: string[] };

// Saves a draft as an order waiting for approval. requestRef names the draft
// version, so a retry (the answer was lost) finds the order it made instead
// of making a second one.
export async function submitDraft(
  query: Query,
  orgId: string,
  userId: string,
  input: { raw: RawDraft; requestRef: string; note: string | null },
): Promise<SubmitResult> {
  const [existing] = await query<{ po_id: string; po_number: string }>("SELECT po_id, po_number FROM purchase_orders WHERE org_id = $1 AND request_ref = $2", [orgId, input.requestRef]);
  if (existing) return { ok: true, poId: existing.po_id, poNumber: existing.po_number, replayed: true };
  const { raw } = input;
  if (raw.lines.length === 0) return { ok: false, reason: "empty" };
  if (!raw.supplierId) return { ok: false, reason: "no_supplier" };
  const [supplier] = await query<{ supplier_id: string }>("SELECT supplier_id FROM suppliers WHERE org_id = $1 AND supplier_id = $2", [orgId, raw.supplierId]);
  if (!supplier) return { ok: false, reason: "unknown_supplier" };

  const skus = raw.lines.map((line) => line.sku);
  const active = await query<{ sku: string }>("SELECT sku FROM products WHERE org_id = $1 AND sku = ANY($2::text[]) AND active", [orgId, skus]);
  const missing = skus.filter((sku) => !active.some((p) => p.sku === sku));
  if (missing.length > 0) return { ok: false, reason: "unavailable", skus: missing };

  const [counter] = await query<{ last_number: number }>(
    `INSERT INTO po_counters (org_id, last_number) VALUES ($1, 1)
     ON CONFLICT (org_id) DO UPDATE SET last_number = po_counters.last_number + 1
     RETURNING last_number`,
    [orgId],
  );
  if (!counter) throw new Error("Taking an order number returned no row.");
  const poNumber = `PO-${String(counter.last_number).padStart(5, "0")}`;
  const [order] = await query<{ po_id: string }>(
    `INSERT INTO purchase_orders (org_id, po_number, supplier_id, note, created_by, request_ref)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING po_id`,
    [orgId, poNumber, raw.supplierId, input.note, userId, input.requestRef],
  );
  if (!order) throw new Error("Saving the order returned no row.");
  // Each line at the product's cost now: the price agreed on this order.
  await query(
    `INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost)
     SELECT $1, $2, d.line_no, p.product_id, d.quantity, p.unit_cost
       FROM unnest($3::text[], $4::int[]) WITH ORDINALITY AS d(sku, quantity, line_no)
       JOIN products AS p ON p.org_id = $1 AND p.sku = d.sku`,
    [orgId, order.po_id, skus, raw.lines.map((line) => line.quantity)],
  );
  return { ok: true, poId: order.po_id, poNumber, replayed: false };
}

// ---- Purchase orders --------------------------------------------------------------

const ORDER_TOTAL = `(SELECT COALESCE(sum(l.quantity * l.unit_cost), 0)::numeric(14,2)::text FROM purchase_order_lines AS l WHERE l.org_id = po.org_id AND l.po_id = po.po_id)`;

export async function readOrder(query: Query, orgId: string, userId: string, by: { poNumber: string } | { poId: string }): Promise<(PurchaseOrder & { po_id: string }) | null> {
  const [order] = await query<Omit<PurchaseOrder, "lines" | "reminders"> & { po_id: string }>(
    `SELECT po.po_id, po.po_number, po.status, sup.name AS supplier, sup.lead_time_days AS supplier_lead_time_days,
            COALESCE(cs.currency, 'USD') AS currency, ${ORDER_TOTAL} AS total, po.note,
            ${iso("po.submitted_at")} AS submitted_at, (po.created_by = $3) AS submitted_by_you,
            ${iso("po.decided_at")} AS decided_at, (po.decided_by IS NOT NULL AND po.decided_by = $3) AS decided_by_you,
            ${iso("po.sent_at")} AS sent_at, ${ymd("po.expected_on")} AS expected_on,
            ${iso("po.received_at")} AS received_at, ${iso("po.cancelled_at")} AS cancelled_at, po.end_reason,
            (po.status = 'sent' AND po.expected_on < current_date) AS late
       FROM purchase_orders AS po
       JOIN suppliers AS sup ON sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
       LEFT JOIN company_settings AS cs ON cs.org_id = po.org_id
      WHERE po.org_id = $1 AND ${"poId" in by ? "po.po_id = $2::uuid" : "po.po_number = $2"}`,
    [orgId, "poId" in by ? by.poId : by.poNumber, userId],
  );
  if (!order) return null;
  const lines = await query<PurchaseOrder["lines"][number]>(
    `SELECT l.line_no, p.sku, p.name, l.quantity, l.unit_cost::text AS unit_cost, (l.quantity * l.unit_cost)::numeric(14,2)::text AS line_total
       FROM purchase_order_lines AS l JOIN products AS p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
    [orgId, order.po_id],
  );
  const reminders = await query<PurchaseOrder["reminders"][number]>(
    `SELECT kind, ${iso("created_at")} AS since, times FROM po_reminders
      WHERE org_id = $1 AND po_id = $2 AND resolved_at IS NULL ORDER BY created_at`,
    [orgId, order.po_id],
  );
  return { ...order, lines, reminders };
}

export async function listOrders(query: Query, orgId: string, userId: string, filter: { status: PoStatus | null; limit: number; cursor: string | null }) {
  // Newest first by number: longer numbers are newer (PO-100000 after PO-99999).
  const orders = await query<{ po_number: string; status: PoStatus; supplier: string; total: string; lines: number; submitted_at: string; submitted_by_you: boolean; expected_on: string | null; late: boolean; open_reminders: number }>(
    `SELECT po.po_number, po.status, sup.name AS supplier, ${ORDER_TOTAL} AS total,
            (SELECT count(*)::int FROM purchase_order_lines AS l WHERE l.org_id = po.org_id AND l.po_id = po.po_id) AS lines,
            ${iso("po.submitted_at")} AS submitted_at, (po.created_by = $2) AS submitted_by_you, ${ymd("po.expected_on")} AS expected_on,
            (po.status = 'sent' AND po.expected_on < current_date) AS late,
            (SELECT count(*)::int FROM po_reminders AS r WHERE r.org_id = po.org_id AND r.po_id = po.po_id AND r.resolved_at IS NULL) AS open_reminders
       FROM purchase_orders AS po JOIN suppliers AS sup ON sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
      WHERE po.org_id = $1 AND ($3::text IS NULL OR po.status = $3)
        AND ($4::text IS NULL OR (length(po.po_number), po.po_number) < (length($4), $4))
      ORDER BY length(po.po_number) DESC, po.po_number DESC LIMIT $5`,
    [orgId, userId, filter.status, filter.cursor, filter.limit + 1],
  );
  const more = orders.length > filter.limit;
  const shown = orders.slice(0, filter.limit);
  return { orders: shown, nextCursor: more ? (shown.at(-1)?.po_number ?? null) : null };
}

// The order's number and status, for the checks before a confirmation.
export async function orderStatus(query: Query, orgId: string, poNumber: string) {
  const [row] = await query<{ po_id: string; status: PoStatus; total: string; supplier: string }>(
    `SELECT po.po_id, po.status, ${ORDER_TOTAL} AS total, sup.name AS supplier
       FROM purchase_orders AS po JOIN suppliers AS sup ON sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
      WHERE po.org_id = $1 AND po.po_number = $2`,
    [orgId, poNumber],
  );
  return row ?? null;
}

export type ChangeResult = { ok: true; poId: string } | { ok: false; reason: "not_found" } | { ok: false; reason: "wrong_status"; status: PoStatus };

async function changeFailed(query: Query, orgId: string, poNumber: string): Promise<ChangeResult> {
  const row = await orderStatus(query, orgId, poNumber);
  return row ? { ok: false, reason: "wrong_status", status: row.status } : { ok: false, reason: "not_found" };
}

// A manager's decision. Only an order still waiting can be decided, checked in
// the UPDATE itself, so two managers deciding at once can't both win.
export async function decideOrder(query: Query, orgId: string, userId: string, poNumber: string, decision: "approved" | "rejected"): Promise<ChangeResult> {
  const [row] = await query<{ po_id: string }>(
    `UPDATE purchase_orders SET status = $3, decided_by = $4, decided_at = now()
      WHERE org_id = $1 AND po_number = $2 AND status = 'pending_approval' RETURNING po_id`,
    [orgId, poNumber, decision, userId],
  );
  if (!row) return changeFailed(query, orgId, poNumber);
  if (decision === "rejected") await resolveReminders(query, orgId, row.po_id);
  return { ok: true, poId: row.po_id };
}

export async function cancelOrder(query: Query, orgId: string, userId: string, poNumber: string): Promise<ChangeResult> {
  const [row] = await query<{ po_id: string }>(
    `UPDATE purchase_orders SET status = 'cancelled', cancelled_by = $3, cancelled_at = now(), end_reason = 'cancelled_by_manager'
      WHERE org_id = $1 AND po_number = $2 AND status IN ('pending_approval', 'approved', 'sent') RETURNING po_id`,
    [orgId, poNumber, userId],
  );
  if (!row) return changeFailed(query, orgId, poNumber);
  await resolveReminders(query, orgId, row.po_id);
  return { ok: true, poId: row.po_id };
}

export type DeliveryResult = ChangeResult | { ok: true; poId: string; replayed: true };

// Receives the whole order: one receive movement per line, with a request_ref
// made from the order and line, so a retried delivery adds nothing twice.
export async function receiveOrder(query: Query, orgId: string, userId: string, poNumber: string): Promise<DeliveryResult> {
  const [order] = await query<{ po_id: string; status: PoStatus }>(
    "SELECT po_id, status FROM purchase_orders WHERE org_id = $1 AND po_number = $2 FOR UPDATE",
    [orgId, poNumber],
  );
  if (!order) return { ok: false, reason: "not_found" };
  if (order.status === "received") return { ok: true, poId: order.po_id, replayed: true };
  if (order.status !== "sent") return { ok: false, reason: "wrong_status", status: order.status };
  await query(
    `INSERT INTO stock_movements (org_id, product_id, quantity_change, kind, po_id, created_by, request_ref)
     SELECT org_id, product_id, quantity, 'receive', po_id, $3, 'po:' || po_id || ':' || line_no
       FROM purchase_order_lines WHERE org_id = $1 AND po_id = $2
     ON CONFLICT (org_id, request_ref) DO NOTHING`,
    [orgId, order.po_id, userId],
  );
  await query(
    "UPDATE purchase_orders SET status = 'received', received_by = $3, received_at = now() WHERE org_id = $1 AND po_id = $2",
    [orgId, order.po_id, userId],
  );
  await resolveReminders(query, orgId, order.po_id);
  return { ok: true, poId: order.po_id };
}

// ---- What the approval Workflow does ----------------------------------------------

export interface OrderState {
  status: PoStatus;
  createdBy: string;
  decidedBy: string | null;
  approvalHours: number;
  // When a sent order counts as overdue: the end of its expected day plus the
  // grace days, in milliseconds since 1970. Null until it is sent.
  dueAtMs: number | null;
}

export async function orderState(query: Query, orgId: string, poId: string): Promise<OrderState | null> {
  const [row] = await query<{ status: PoStatus; created_by: string; decided_by: string | null; approval_hours: number; due_at_ms: string | null }>(
    `SELECT po.status, po.created_by, po.decided_by, COALESCE(cs.approval_reminder_hours, 24) AS approval_hours,
            (extract(epoch FROM (po.expected_on + COALESCE(cs.delivery_grace_days, 2) + 1)::timestamp AT TIME ZONE 'UTC') * 1000)::bigint::text AS due_at_ms
       FROM purchase_orders AS po LEFT JOIN company_settings AS cs ON cs.org_id = po.org_id
      WHERE po.org_id = $1 AND po.po_id = $2`,
    [orgId, poId],
  );
  if (!row) return null;
  return { status: row.status, createdBy: row.created_by, decidedBy: row.decided_by, approvalHours: row.approval_hours, dueAtMs: row.due_at_ms === null ? null : Number(row.due_at_ms) };
}

// Approved -> sent, with the date the supplier's lead time gives.
export async function markSent(query: Query, orgId: string, poId: string): Promise<boolean> {
  const rows = await query(
    `UPDATE purchase_orders AS po SET status = 'sent', sent_at = now(), expected_on = current_date + sup.lead_time_days
       FROM suppliers AS sup
      WHERE po.org_id = $1 AND po.po_id = $2 AND po.status = 'approved'
        AND sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
      RETURNING po.po_id`,
    [orgId, poId],
  );
  if (rows.length > 0) await resolveReminders(query, orgId, poId, "approval_overdue");
  return rows.length > 0;
}

// The approver lost the right to approve before the order was sent: the
// approval no longer stands, and the order waits for a manager again.
export async function revertApproval(query: Query, orgId: string, poId: string): Promise<boolean> {
  const rows = await query(
    `UPDATE purchase_orders SET status = 'pending_approval', decided_by = NULL, decided_at = NULL
      WHERE org_id = $1 AND po_id = $2 AND status = 'approved' RETURNING po_id`,
    [orgId, poId],
  );
  return rows.length > 0;
}

// Ends an order that can't go on, as the approval run's service identity.
export async function endOrder(query: Query, orgId: string, poId: string, by: string, reason: "approval_expired" | "starter_removed"): Promise<boolean> {
  const rows = await query(
    `UPDATE purchase_orders SET status = 'cancelled', cancelled_by = $3, cancelled_at = now(), end_reason = $4
      WHERE org_id = $1 AND po_id = $2 AND status IN ('pending_approval', 'approved') RETURNING po_id`,
    [orgId, poId, by, reason],
  );
  if (rows.length > 0) await resolveReminders(query, orgId, poId);
  return rows.length > 0;
}

// Raises the order's open reminder of this kind, or adds one.
export async function raiseReminder(query: Query, orgId: string, poId: string, kind: "approval_overdue" | "delivery_overdue"): Promise<void> {
  await query(
    `INSERT INTO po_reminders (org_id, po_id, kind) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, po_id, kind) WHERE resolved_at IS NULL
     DO UPDATE SET times = po_reminders.times + 1, last_at = now()`,
    [orgId, poId, kind],
  );
}

export async function resolveReminders(query: Query, orgId: string, poId: string, kind?: "approval_overdue" | "delivery_overdue"): Promise<void> {
  await query(
    "UPDATE po_reminders SET resolved_at = now() WHERE org_id = $1 AND po_id = $2 AND resolved_at IS NULL AND ($3::text IS NULL OR kind = $3)",
    [orgId, poId, kind ?? null],
  );
}
