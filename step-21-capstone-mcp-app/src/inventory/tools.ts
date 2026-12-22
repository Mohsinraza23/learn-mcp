import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CONFIRM_NOTE, confirmationToken, oneLine, quoted } from "../confirm";
import { recoverable, toolError, TRY_AGAIN } from "../errors";
import { rateLimited } from "../rate-limit";
import { scopeFor, type ToolName } from "../scopes";
import { isAdmin, tenantEnvelope } from "../tenant";
import { strict, type ToolDeps } from "../tools";
import type { DraftState } from "../user-state";
import { WIDGETS } from "../widgets/resources";
import {
  type Draft,
  getProductOutput,
  kpisOutput,
  listPurchaseOrdersOutput,
  listStockOutput,
  listSuppliersOutput,
  MOVEMENT_KINDS,
  movementOutput,
  PO_STATUSES,
  poCardOutput,
  type PurchaseOrder,
  reorderFormOutput,
  settingsOutput,
  type StockItem,
  stockItem,
} from "./results";
import {
  cancelOrder,
  decideOrder,
  getProduct,
  listOrders,
  listStock,
  listSuppliers,
  lowItems,
  orderStatus,
  productsForDraft,
  readKpis,
  readOrder,
  readSettings,
  receiveOrder,
  recordMovement,
  renderDraft,
  submitDraft,
  supplierByName,
  supplierChoices,
  updateSettings,
  upsertProduct,
  upsertSupplier,
} from "./store";

// Stockroom Inventory's tools (step 21, instruction 4; NOTES.md, section 4).
//
// Roles: Better Auth's member is STAFF, and owner and admin are MANAGERS
// (src/tenant.ts isAdmin). Every manager-only tool checks the role inside the
// handler, on every call, from the role read for this request; the OAuth scope
// (src/scopes.ts) is a separate ceiling on what the connection may do.
//
// Every tool: a strict Zod input (an unknown argument such as org_id is
// refused, never ignored), an outputSchema the SDK checks, a short text answer
// for clients that draw no screen, recoverable errors, and no company or user
// ID in or out. Data is reached only through database.forTenant, which sets
// the company for row-level security; the user's draft only through their
// own Durable Object.

// Annotations: what a host may assume. All act only on this server's stores.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_SAME_AGAIN = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_NEW = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTROYS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

// ---- Shared input fields -------------------------------------------------------

const SKU_ERROR = "sku must be 1 to 40 letters, digits, dots, dashes or underscores, starting with a letter or digit, such as A4-BOX.";
const sku = z.string({ error: SKU_ERROR }).regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, SKU_ERROR).describe("The product's SKU, such as A4-BOX. Case doesn't matter.");
const PO_ERROR = "po_number must look like PO-00012.";
const poNumber = z.string({ error: PO_ERROR }).regex(/^[Pp][Oo]-\d{5,9}$/, PO_ERROR).describe("The order number, such as PO-00012.");
const REF_ERROR = "request_ref must be 8 to 64 letters, digits, dashes or underscores: a new random value for each new movement, and the SAME value when retrying one.";
const requestRef = z.string({ error: REF_ERROR }).regex(/^[A-Za-z0-9_-]{8,64}$/, REF_ERROR);
const MONEY_ERROR = "unit_cost must be an amount such as 4.50: digits, with at most two after the point.";
const moneyIn = z.string({ error: MONEY_ERROR }).regex(/^\d{1,10}(\.\d{1,2})?$/, MONEY_ERROR);
const supplierName = z.string().trim().min(1, "supplier must not be empty.").max(120, "supplier is at most 120 characters.");
const limit = z.number().int().min(1).max(50).default(25).describe("How many to return in this page, 1 to 50. Defaults to 25.");

const upper = (text: string) => text.toUpperCase();
const money = (currency: string, amount: string) => `${currency} ${amount}`;

// Text answer plus structured content.
const answer = <T extends Record<string, unknown>>(text: string, structuredContent: T) => ({ content: [{ type: "text" as const, text }], structuredContent });

function managersOnly(action: string) {
  return toolError(
    `Forbidden (403): only a manager (an owner or admin of this company) can ${action}, and you are staff. Calling again won't help: tell the user to ask one of their company's managers.`,
  );
}

const stockLine = (item: StockItem, currency: string) =>
  `- ${item.sku} ${oneLine(item.name)}: ${item.on_hand} ${oneLine(item.unit)} on hand (reorder at ${item.reorder_point})${item.low ? `, LOW, suggest ${item.suggested_qty}` : ""}, ${money(currency, item.unit_cost)} each${item.supplier ? `, from ${quoted(item.supplier)}` : ""}`;

const STATUS_WORDS: Record<PurchaseOrder["status"], string> = {
  pending_approval: "waiting for a manager's approval",
  approved: "approved, being sent to the supplier",
  rejected: "rejected",
  sent: "sent to the supplier",
  received: "received",
  cancelled: "cancelled",
};

function orderText(order: PurchaseOrder): string {
  const lines = order.lines.map((l) => `- ${l.sku} ${oneLine(l.name)}: ${l.quantity} x ${l.unit_cost} = ${l.line_total}`);
  const extra = [
    order.expected_on && order.status === "sent" ? `Expected on ${order.expected_on}${order.late ? " (LATE)" : ""}.` : null,
    order.end_reason ? `Ended: ${order.end_reason}.` : null,
    order.reminders.length > 0 ? `Open reminders: ${order.reminders.map((r) => `${r.kind} (x${r.times})`).join(", ")}.` : null,
    order.note ? `Note: ${quoted(order.note)}.` : null,
  ].filter((part) => part !== null);
  return `${order.po_number} from ${quoted(order.supplier)}: ${STATUS_WORDS[order.status]}. Total ${money(order.currency, order.total)}.\n${lines.join("\n")}${extra.length ? `\n${extra.join(" ")}` : ""}`;
}

function draftText(draft: Draft): string {
  if (draft.empty) return "Your purchase-order draft is empty. Add lines with add_to_po_draft or the reorder form (open_reorder_form).";
  const lines = draft.lines.map((l) => `- ${l.sku} ${oneLine(l.name)}: ${l.quantity} x ${l.unit_cost} = ${l.line_total}${l.available ? "" : " (NO LONGER AVAILABLE: remove it before submitting)"}`);
  return `Your draft for ${draft.supplier ? quoted(draft.supplier) : "(no supplier)"}: ${draft.lines.length} line(s), total ${money(draft.currency, draft.total)}. Not submitted yet; submit_po_draft sends it for a manager's approval.\n${lines.join("\n")}`;
}

// The tool's text when an order can't be found in this company.
const noOrder = (number: string) =>
  toolError(`No purchase order ${number} in this company. Check the number with list_purchase_orders. (Orders of other companies can't be seen from this connection.)`);

export function registerInventoryTools(server: McpServer, deps: ToolDeps): void {
  const { tenant, call, database, userState, confirm, approvals } = deps;
  const { orgId, userId } = tenant;
  const read = <T>(work: Parameters<typeof database.forTenant<T>>[1]) => database.forTenant(tenant, work);
  const write = <T>(work: Parameters<typeof database.forTenant<T>>[1]) => database.forTenant(tenant, work, { write: true });
  const reads = <A, R>(name: ToolName, handler: (args: A) => Promise<R>) => recoverable(call, name, TRY_AGAIN, handler);
  const writes = <A, R>(name: ToolName, handler: Parameters<typeof rateLimited<A, R>>[1]) => recoverable(call, name, TRY_AGAIN, rateLimited({ userState, call }, handler));

  const draftCard = async (state: DraftState) =>
    read(async (query) => renderDraft(query, orgId, state, (await readSettings(query, orgId)).currency));
  const orderCard = async (by: { poId: string } | { poNumber: string }) => {
    const order = await read((query) => readOrder(query, orgId, userId, by));
    if (!order) return null;
    const { po_id: _poId, ...shown } = order;
    return shown;
  };

  // ---- Stock ----------------------------------------------------------------------

  const listStockInput = strict(
    "list_stock",
    {
      search: z.string().trim().min(1).max(60).optional().describe("Part of a SKU or product name."),
      supplier: supplierName.optional().describe("Only products whose preferred supplier has this exact name."),
      low_only: z.boolean().default(false).describe("Only products at or below their reorder point."),
      limit,
      cursor: sku.optional().describe("The nextCursor from a previous list_stock call with the same filters. Leave out for the first page."),
    },
    "search, supplier, low_only, limit and cursor",
  );
  registerAppTool(
    server,
    "list_stock",
    {
      ...{ scopeChallenge: scopeFor("list_stock") },
      title: "Show stock",
      description:
        "Shows stock on hand for this company's active products as an interactive table (in apps that show screens; elsewhere as text), by SKU: on hand, reorder point, whether it is low and how many to reorder, cost and preferred supplier. Use it when the user wants to see, check or find stock, such as \"what's low?\" (low_only true) or \"how many A4 boxes do we have?\" (search). Every answer also says how many products match and how many are low. When nextCursor is not null, call again with it and the same filters for the next page. For the overall picture use get_inventory_kpis; to reorder use open_reorder_form.",
      inputSchema: listStockInput,
      outputSchema: listStockOutput,
      annotations: READ,
      _meta: { ui: { resourceUri: WIDGETS.stockTable.uri } },
    },
    reads("list_stock", async (args: z.infer<typeof listStockInput>) => {
      const result = await read(async (query) => ({
        currency: (await readSettings(query, orgId)).currency,
        ...(await listStock(query, orgId, { text: args.search ?? null, supplier: args.supplier ?? null, lowOnly: args.low_only }, { limit: args.limit, cursor: args.cursor ? upper(args.cursor) : null })),
      }));
      let text =
        result.matching === 0
          ? "No active products match."
          : `${result.items.length} product(s) on this page; ${result.matching} match in all, ${result.low_matching} of them low.\n${result.items.map((i) => stockLine(i, result.currency)).join("\n")}`;
      if (result.nextCursor) text += `\nMore products: call list_stock with cursor "${result.nextCursor}" and the same filters.`;
      return answer(text, result);
    }),
  );

  const getProductInput = strict("get_product", { sku }, "sku");
  server.registerTool(
    "get_product",
    {
      scopeChallenge: scopeFor("get_product"),
      title: "Get a product",
      description: "One product of this company by SKU: stock on hand, reorder point and quantity, cost, supplier and lead time, and its latest 10 stock movements (who did each is shown only as by_you). Use it for questions about a single item's history, such as \"why is A4-BOX so low?\".",
      inputSchema: getProductInput,
      outputSchema: getProductOutput,
      annotations: READ,
    },
    reads("get_product", async ({ sku: given }: z.infer<typeof getProductInput>) => {
      const code = upper(given);
      const result = await read(async (query) => {
        const found = await getProduct(query, orgId, userId, code);
        return found ? { currency: (await readSettings(query, orgId)).currency, ...found } : null;
      });
      if (!result) return toolError(`No product with SKU ${code} in this company. Find SKUs with list_stock (search by part of the name).`);
      const moves = result.movements.map((m) => `- ${m.at} ${m.kind} ${m.quantity_change > 0 ? "+" : ""}${m.quantity_change}${m.po_number ? ` (${m.po_number})` : ""}${m.reason ? ` ${quoted(m.reason)}` : ""}${m.by_you ? " by you" : ""}`);
      const text = `${stockLine(result.product, result.currency).slice(2)}${result.product.active ? "" : " (INACTIVE)"}\nLatest movements:\n${moves.length ? moves.join("\n") : "(none yet)"}`;
      return answer(text, result);
    }),
  );

  server.registerTool(
    "list_suppliers",
    {
      scopeChallenge: scopeFor("list_suppliers"),
      title: "List suppliers",
      description: "This company's suppliers by name, with contact details, lead time in days, payment terms and how many active products name each as preferred.",
      inputSchema: strict("list_suppliers", {}, "no arguments"),
      outputSchema: listSuppliersOutput,
      annotations: READ,
    },
    reads("list_suppliers", async () => {
      const result = await read((query) => listSuppliers(query, orgId));
      const text =
        result.total === 0
          ? "No suppliers yet. A manager can add one with upsert_supplier."
          : `${result.total} supplier(s)${result.truncated ? " (first 100 shown)" : ""}:\n${result.suppliers.map((s) => `- ${quoted(s.name)}: lead time ${s.lead_time_days} day(s)${s.payment_terms ? `, terms ${quoted(s.payment_terms)}` : ""}, ${s.products} product(s)`).join("\n")}`;
      return answer(text, result);
    }),
  );

  registerAppTool(
    server,
    "get_inventory_kpis",
    {
      ...{ scopeChallenge: scopeFor("get_inventory_kpis") },
      title: "Inventory dashboard",
      description:
        "Shows how this company's stockroom is doing as a dashboard of key figures (in apps that show screens; elsewhere as text): stock value, products, low stock, stock-outs, open purchase orders and their value, orders waiting for approval and the oldest wait, late deliveries, open reminders, and the 10 emptiest low items. Use it for \"how are we doing?\", \"what needs attention?\" or a morning check. To act on low items use open_reorder_form.",
      inputSchema: strict("get_inventory_kpis", {}, "no arguments"),
      outputSchema: kpisOutput,
      annotations: READ,
      _meta: { ui: { resourceUri: WIDGETS.kpiDashboard.uri } },
    },
    reads("get_inventory_kpis", async () => {
      const k = await read(async (query) => ({ currency: (await readSettings(query, orgId)).currency, ...(await readKpis(query, orgId)) }));
      const text = [
        `Stock value ${money(k.currency, k.stock_value)} over ${k.products} product(s).`,
        `${k.low_stock} low, ${k.stock_outs} out of stock.`,
        `${k.open_pos} open purchase order(s) worth ${money(k.currency, k.open_po_value)}; ${k.awaiting_approval} waiting for approval${k.oldest_awaiting_hours !== null ? ` (oldest ${k.oldest_awaiting_hours} h)` : ""}; ${k.late_deliveries} late.`,
        `${k.open_reminders} open reminder(s).`,
        k.low_items.length ? `Emptiest low items:\n${k.low_items.map((i) => stockLine(i, k.currency)).join("\n")}` : "",
      ].filter(Boolean).join("\n");
      return answer(text, k);
    }),
  );

  // ---- Reordering: the form and the draft (extra 1: Durable Object) ----------------

  registerAppTool(
    server,
    "open_reorder_form",
    {
      ...{ scopeChallenge: scopeFor("open_reorder_form") },
      title: "Open the reorder form",
      description:
        "Opens a reorder form (in apps that show screens; elsewhere as text) with this company's low-stock items, the suggested quantity for each and their preferred suppliers, beside the user's current purchase-order draft. The form adds lines to the draft and submits it through add_to_po_draft and submit_po_draft. Use it when the user wants to reorder, restock or \"order what's low\". It changes nothing by itself.",
      inputSchema: strict("open_reorder_form", {}, "no arguments"),
      outputSchema: reorderFormOutput,
      annotations: READ,
      _meta: { ui: { resourceUri: WIDGETS.reorderForm.uri } },
    },
    reads("open_reorder_form", async () => {
      const state = await userState.draftRead();
      const result = await read(async (query) => {
        const { currency } = await readSettings(query, orgId);
        return { currency, items: await lowItems(query, orgId, 50), suppliers: await supplierChoices(query, orgId), draft: await renderDraft(query, orgId, state, currency) };
      });
      const text =
        result.items.length === 0
          ? `Nothing is low right now. ${draftText(result.draft)}`
          : `${result.items.length} low item(s) to reorder:\n${result.items.map((i) => stockLine(i, result.currency)).join("\n")}\n${draftText(result.draft)}`;
      return answer(text, result);
    }),
  );

  const addInput = strict(
    "add_to_po_draft",
    {
      lines: z
        .array(strict("add_to_po_draft", { sku, quantity: z.number().int().min(0).max(100000).describe("With mode set: the new quantity (0 removes the line). With mode add: how many to add.") }, "sku and quantity"))
        .min(1, "lines needs at least one line.")
        .max(20, "At most 20 lines per call.")
        .describe("The lines to set or add."),
      mode: z.enum(["set", "add"]).default("set").describe("set (default): each quantity replaces the line's quantity. add: each is added to it."),
      supplier: supplierName.optional().describe("The supplier to order from. Leave out to use the draft's supplier, or for a new draft the products' preferred supplier."),
    },
    "lines, mode and supplier",
  );
  registerAppTool(
    server,
    "add_to_po_draft",
    {
      ...{ scopeChallenge: scopeFor("add_to_po_draft") },
      title: "Add to the purchase-order draft",
      description:
        "Adds, changes or removes lines in the signed-in user's own purchase-order draft, which keeps between messages and between Claude, ChatGPT and the reorder form. A draft is for one supplier; prices come from the catalog when it is submitted. Nothing is ordered until submit_po_draft. Example: \"add 20 A4-BOX\" is lines [{sku: A4-BOX, quantity: 20}] with mode add.",
      inputSchema: addInput,
      outputSchema: poCardOutput,
      annotations: WRITE_SAME_AGAIN,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    writes("add_to_po_draft", async (args: z.infer<typeof addInput>) => {
      const lines = args.lines.map((l) => ({ sku: upper(l.sku), quantity: l.quantity }));
      const skus = lines.map((l) => l.sku);
      const repeated = skus.filter((s, i) => skus.indexOf(s) !== i);
      if (repeated.length) return toolError(`Each SKU may appear once per call; ${[...new Set(repeated)].join(", ")} appears more than once. Nothing was changed.`);

      const current = await userState.draftRead();
      const found = await read(async (query) => ({
        products: await productsForDraft(query, orgId, skus),
        supplier: args.supplier ? await supplierByName(query, orgId, args.supplier) : null,
      }));
      const unknown = skus.filter((s) => !found.products.some((p) => p.sku === s));
      if (unknown.length) return toolError(`No product with SKU ${unknown.join(", ")} in this company. Nothing was changed. Find SKUs with list_stock.`);
      const adding = lines.filter((l) => l.quantity > 0).map((l) => l.sku);
      const inactive = found.products.filter((p) => !p.active && adding.includes(p.sku)).map((p) => p.sku);
      if (inactive.length) return toolError(`${inactive.join(", ")} is no longer active and can't be ordered. Nothing was changed.`);
      if (args.supplier && !found.supplier) return toolError(`No supplier named ${quoted(args.supplier)} in this company. Nothing was changed. See list_suppliers.`);

      let supplierId = found.supplier?.supplier_id ?? (current.lines.length > 0 ? current.supplierId : null);
      // Without an explicit supplier, a product is only added to a draft for
      // its own preferred supplier: ordering it from another one quietly
      // would surprise the user. Naming the supplier overrides this.
      if (!found.supplier && supplierId) {
        const elsewhere = found.products.filter((p) => adding.includes(p.sku) && p.supplier_id !== null && p.supplier_id !== supplierId).map((p) => p.sku);
        if (elsewhere.length) {
          return toolError(
            `Your draft is for another supplier than ${elsewhere.join(", ")} usually comes from, and one order goes to one supplier. Submit or clear the draft first, or to buy it from the draft's supplier anyway, call again with that supplier's name as supplier. Nothing was changed.`,
          );
        }
      }
      if (!supplierId) {
        const preferred = [...new Set(found.products.filter((p) => adding.includes(p.sku)).map((p) => p.supplier_id))];
        if (preferred.length !== 1 || preferred[0] === null) {
          return toolError("Say which supplier to order these from (the supplier argument): they don't share one preferred supplier. Nothing was changed. See list_suppliers.");
        }
        supplierId = preferred[0] ?? null;
      }
      if (!supplierId) return toolError("Say which supplier to order from (the supplier argument). Nothing was changed.");

      const changed = await userState.draftChange({ supplierId, lines, mode: args.mode });
      if (!changed.ok) {
        return toolError(
          changed.reason === "other_supplier"
            ? "Your draft is for another supplier, and one order goes to one supplier. Submit it (submit_po_draft) or clear it (clear_po_draft) first. Nothing was changed."
            : "A draft can have at most 50 lines. Submit this one first. Nothing was changed.",
        );
      }
      const draft = await draftCard(changed.draft);
      return answer(draftText(draft), { order: null, draft });
    }),
  );

  registerAppTool(
    server,
    "view_po_draft",
    {
      ...{ scopeChallenge: scopeFor("view_po_draft") },
      title: "View the purchase-order draft",
      description: "Shows the signed-in user's own purchase-order draft: supplier, lines at today's catalog prices, total, and any line that can no longer be ordered. Each person has their own draft.",
      inputSchema: strict("view_po_draft", {}, "no arguments"),
      outputSchema: poCardOutput,
      annotations: READ,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    reads("view_po_draft", async () => {
      const draft = await draftCard(await userState.draftRead());
      return answer(draftText(draft), { order: null, draft });
    }),
  );

  const clearInput = strict("clear_po_draft", { confirmation_token: confirmationToken }, "confirmation_token");
  server.registerTool(
    "clear_po_draft",
    {
      scopeChallenge: scopeFor("clear_po_draft"),
      title: "Clear the purchase-order draft",
      description: `Empties the signed-in user's own purchase-order draft. Submitted orders are not affected. ${CONFIRM_NOTE}`,
      inputSchema: clearInput,
      outputSchema: poCardOutput,
      annotations: DESTROYS,
    },
    writes("clear_po_draft", async (args: z.infer<typeof clearInput>, ctx) => {
      const state = await userState.draftRead();
      const before = await draftCard(state);
      if (before.empty) return answer("Your draft is already empty. Nothing was changed.", { order: null, draft: before });
      const stop = await confirm(ctx, {
        tool: "clear_po_draft",
        args,
        summary: `Empty your purchase-order draft for ${before.supplier ? quoted(before.supplier) : "(no supplier)"}: ${before.lines.length} line(s), total ${money(before.currency, before.total)}. It can't be undone.`,
        word: "clear",
      });
      if (stop) return stop;
      if (!(await userState.draftClear(state.version))) return toolError("Your draft changed while you were confirming, so it was NOT cleared. Look at it again (view_po_draft) and try again if you still want to.");
      const draft = await draftCard(await userState.draftRead());
      return answer("Your draft is now empty.", { order: null, draft });
    }),
  );

  const submitInput = strict(
    "submit_po_draft",
    { note: z.string().trim().min(1).max(500).optional().describe("A note for the approving manager and the supplier, such as a delivery instruction.") },
    "note",
  );
  registerAppTool(
    server,
    "submit_po_draft",
    {
      ...{ scopeChallenge: scopeFor("submit_po_draft") },
      title: "Submit the purchase-order draft",
      description:
        "Saves the signed-in user's draft as a purchase order waiting for a manager's approval, at today's catalog prices, and empties the draft. A manager then approves or rejects it with decide_purchase_order; managers get reminders while it waits, and once approved it is sent and its delivery is tracked. Submitting the same draft again (for example after a lost answer) returns the same order instead of making a second one.",
      inputSchema: submitInput,
      outputSchema: poCardOutput,
      annotations: WRITE_NEW,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    writes("submit_po_draft", async (args: z.infer<typeof submitInput>) => {
      const state = await userState.draftRead();
      if (state.lines.length === 0 || !state.draftId) return toolError("Your draft is empty, so there is nothing to submit. Add lines with add_to_po_draft or open_reorder_form.");
      const reference = `${state.draftId}-v${state.version}`;
      const saved = await write((query) => submitDraft(query, orgId, userId, { raw: state, requestRef: reference, note: args.note ?? null }));
      if (!saved.ok) {
        const reasons = {
          empty: "Your draft is empty, so there is nothing to submit.",
          no_supplier: "Your draft has no supplier. Add a line with the supplier argument.",
          unknown_supplier: "Your draft's supplier no longer exists. Clear the draft (clear_po_draft) and start again.",
          unavailable: `These products are no longer active: ${"skus" in saved ? saved.skus.join(", ") : ""}. Remove them with add_to_po_draft (quantity 0), then submit again.`,
        } as const;
        return toolError(`${reasons[saved.reason]} Nothing was submitted.`);
      }
      // The run starts after the order is saved. If starting it fails, the
      // error asks for a retry, which finds the same order and starts it then.
      await approvals.start({ envelope: tenantEnvelope(tenant), poId: saved.poId });
      await userState.draftClear(state.version);
      const order = await orderCard({ poId: saved.poId });
      if (!order) throw new Error("The order was saved but can't be read back.");
      return answer(`${saved.replayed ? "This draft was already submitted: " : "Submitted. "}${orderText(order)}\nA manager approves or rejects it with decide_purchase_order.`, { order, draft: null });
    }),
  );

  // ---- Purchase orders --------------------------------------------------------------

  const listOrdersInput = strict(
    "list_purchase_orders",
    {
      status: z.enum(PO_STATUSES).optional().describe("Only orders with this status, such as pending_approval."),
      limit,
      cursor: poNumber.optional().describe("The nextCursor from a previous call with the same status. Leave out for the first page."),
    },
    "status, limit and cursor",
  );
  server.registerTool(
    "list_purchase_orders",
    {
      scopeChallenge: scopeFor("list_purchase_orders"),
      title: "List purchase orders",
      description: "This company's purchase orders, newest first: number, status, supplier, total, lines, expected date, whether it is late and its open reminders. Use status pending_approval for \"what needs approving?\". For one order's lines use get_purchase_order.",
      inputSchema: listOrdersInput,
      outputSchema: listPurchaseOrdersOutput,
      annotations: READ,
    },
    reads("list_purchase_orders", async (args: z.infer<typeof listOrdersInput>) => {
      const result = await read(async (query) => ({
        currency: (await readSettings(query, orgId)).currency,
        ...(await listOrders(query, orgId, userId, { status: args.status ?? null, limit: args.limit, cursor: args.cursor ? upper(args.cursor) : null })),
      }));
      let text =
        result.orders.length === 0
          ? "No purchase orders match."
          : result.orders.map((o) => `- ${o.po_number} ${o.status} ${quoted(o.supplier)}: ${money(result.currency, o.total)}, ${o.lines} line(s)${o.late ? ", LATE" : ""}${o.open_reminders ? `, ${o.open_reminders} reminder(s)` : ""}`).join("\n");
      if (result.nextCursor) text += `\nMore orders: call list_purchase_orders with cursor "${result.nextCursor}" and the same status.`;
      return answer(text, result);
    }),
  );

  const getOrderInput = strict("get_purchase_order", { po_number: poNumber }, "po_number");
  registerAppTool(
    server,
    "get_purchase_order",
    {
      ...{ scopeChallenge: scopeFor("get_purchase_order") },
      title: "Show a purchase order",
      description: "Shows one purchase order of this company as a card (in apps that show screens; elsewhere as text): lines, total, status from submitted to received, expected date, and open reminders. Use it for \"where is PO-00012?\" or before deciding on an order.",
      inputSchema: getOrderInput,
      outputSchema: poCardOutput,
      annotations: READ,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    reads("get_purchase_order", async ({ po_number }: z.infer<typeof getOrderInput>) => {
      const number = upper(po_number);
      const order = await orderCard({ poNumber: number });
      if (!order) return noOrder(number);
      return answer(orderText(order), { order, draft: null });
    }),
  );

  const decideInput = strict(
    "decide_purchase_order",
    { po_number: poNumber, decision: z.enum(["approve", "reject"]).describe("approve sends the order to the supplier; reject ends it."), confirmation_token: confirmationToken },
    "po_number, decision and confirmation_token",
  );
  server.registerTool(
    "decide_purchase_order",
    {
      scopeChallenge: scopeFor("decide_purchase_order"),
      title: "Approve or reject a purchase order",
      description: `Approves or rejects a purchase order of this company that is waiting for approval. Managers only (owners and admins); staff get a Forbidden error. An approved order is sent to the supplier, which commits the company's money, once the approval run has checked the manager still may approve. ${CONFIRM_NOTE}`,
      inputSchema: decideInput,
      outputSchema: poCardOutput,
      annotations: DESTROYS,
    },
    writes("decide_purchase_order", async (args: z.infer<typeof decideInput>, ctx) => {
      if (!isAdmin(tenant)) return managersOnly("approve or reject purchase orders");
      const number = upper(args.po_number);
      const found = await read((query) => orderStatus(query, orgId, number));
      if (!found) return noOrder(number);
      if (found.status !== "pending_approval") return toolError(`${number} is ${STATUS_WORDS[found.status]}, so it can't be decided now. Nothing was changed.`);
      const approve = args.decision === "approve";
      const stop = await confirm(ctx, {
        tool: "decide_purchase_order",
        args,
        summary: approve
          ? `Approve ${number} from ${quoted(found.supplier)} for a total of ${found.total}. It is then sent to the supplier, committing that amount.`
          : `Reject ${number} from ${quoted(found.supplier)} (total ${found.total}). It ends and is not sent.`,
        word: number,
      });
      if (stop) return stop;
      const decided = await write((query) => decideOrder(query, orgId, userId, number, approve ? "approved" : "rejected"));
      if (!decided.ok) return decided.reason === "not_found" ? noOrder(number) : toolError(`${number} is ${STATUS_WORDS[decided.status]} now (it changed while you were confirming). Nothing was changed.`);
      const woke = await approvals.notify(decided.poId, tenantEnvelope(tenant));
      const order = await orderCard({ poId: decided.poId });
      if (!order) throw new Error("The order was decided but can't be read back.");
      const next = approve ? (woke ? " The approval run sends it to the supplier now." : " The approval run will send it at its next check.") : "";
      return answer(`${approve ? "Approved" : "Rejected"}.${next}\n${orderText(order)}`, { order, draft: null });
    }),
  );

  const deliveryInput = strict("confirm_delivery", { po_number: poNumber }, "po_number");
  registerAppTool(
    server,
    "confirm_delivery",
    {
      ...{ scopeChallenge: scopeFor("confirm_delivery") },
      title: "Confirm a delivery",
      description: "Records that a sent purchase order of this company arrived in full: adds every line to stock as a receipt and closes the order and its reminders. Confirming the same delivery again adds nothing. For a short or damaged delivery, record what came with record_stock_movement instead and tell a manager.",
      inputSchema: deliveryInput,
      outputSchema: poCardOutput,
      annotations: WRITE_SAME_AGAIN,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    writes("confirm_delivery", async ({ po_number }: z.infer<typeof deliveryInput>) => {
      const number = upper(po_number);
      const received = await write((query) => receiveOrder(query, orgId, userId, number));
      if (!received.ok) return received.reason === "not_found" ? noOrder(number) : toolError(`${number} is ${STATUS_WORDS[received.status]}; only a sent order can be received. Nothing was changed.`);
      const replayed = "replayed" in received;
      if (!replayed) await approvals.notify(received.poId, tenantEnvelope(tenant));
      const order = await orderCard({ poId: received.poId });
      if (!order) throw new Error("The order was received but can't be read back.");
      return answer(`${replayed ? "Already received earlier; nothing was added again." : "Received, and added to stock."}\n${orderText(order)}`, { order, draft: null });
    }),
  );

  const cancelInput = strict("cancel_purchase_order", { po_number: poNumber, confirmation_token: confirmationToken }, "po_number and confirmation_token");
  server.registerTool(
    "cancel_purchase_order",
    {
      scopeChallenge: scopeFor("cancel_purchase_order"),
      title: "Cancel a purchase order",
      description: `Cancels a purchase order of this company that hasn't been received (waiting, approved or sent). Managers only. If it was already sent, tell the supplier too: this server doesn't contact suppliers. ${CONFIRM_NOTE}`,
      inputSchema: cancelInput,
      outputSchema: poCardOutput,
      annotations: DESTROYS,
    },
    writes("cancel_purchase_order", async (args: z.infer<typeof cancelInput>, ctx) => {
      if (!isAdmin(tenant)) return managersOnly("cancel purchase orders");
      const number = upper(args.po_number);
      const found = await read((query) => orderStatus(query, orgId, number));
      if (!found) return noOrder(number);
      if (!["pending_approval", "approved", "sent"].includes(found.status)) return toolError(`${number} is ${STATUS_WORDS[found.status]}, so it can't be cancelled. Nothing was changed.`);
      const stop = await confirm(ctx, {
        tool: "cancel_purchase_order",
        args,
        summary: `Cancel ${number} from ${quoted(found.supplier)} (total ${found.total}, now ${STATUS_WORDS[found.status]}).${found.status === "sent" ? " It was already sent: tell the supplier yourself." : ""} It can't be undone.`,
        word: number,
      });
      if (stop) return stop;
      const cancelled = await write((query) => cancelOrder(query, orgId, userId, number));
      if (!cancelled.ok) return cancelled.reason === "not_found" ? noOrder(number) : toolError(`${number} is ${STATUS_WORDS[cancelled.status]} now. Nothing was changed.`);
      await approvals.notify(cancelled.poId, tenantEnvelope(tenant));
      const order = await orderCard({ poId: cancelled.poId });
      if (!order) throw new Error("The order was cancelled but can't be read back.");
      return answer(`Cancelled.\n${orderText(order)}`, { order, draft: null });
    }),
  );

  // ---- Stock movements ----------------------------------------------------------------

  const movementInput = strict(
    "record_stock_movement",
    {
      sku,
      kind: z.enum(MOVEMENT_KINDS).describe("receive: goods in. sale: goods out. adjust: a correction up or down. count: a stock count (quantity is what was counted). write_off: damaged or lost goods (managers only)."),
      quantity: z.number().int().min(-100000).max(1000000).describe("receive, sale, write_off: how many (1 or more). adjust: the change, + or - (not 0). count: how many were counted (0 or more)."),
      reason: z.string().trim().min(1).max(200).optional().describe("Why. Required for adjust and write_off."),
      request_ref: requestRef.describe("A new random value for each new movement, such as a UUID. Send the SAME value to retry a call whose answer was lost: it is recorded once."),
      confirmation_token: confirmationToken,
    },
    "sku, kind, quantity, reason, request_ref and confirmation_token",
  );
  server.registerTool(
    "record_stock_movement",
    {
      scopeChallenge: scopeFor("record_stock_movement"),
      title: "Record a stock movement",
      description: `Records goods in or out of this company's stock for one product: a receipt, a sale, an adjustment, a count, or a write-off. Stock can't go below zero. Returns the new stock on hand and whether it is now low. A write-off is for managers only and asks first: ${CONFIRM_NOTE} To receive a whole purchase order use confirm_delivery instead.`,
      inputSchema: movementInput,
      outputSchema: movementOutput,
      annotations: WRITE_SAME_AGAIN,
    },
    writes("record_stock_movement", async (args: z.infer<typeof movementInput>, ctx) => {
      const { kind, quantity } = args;
      const code = upper(args.sku);
      if ((kind === "receive" || kind === "sale" || kind === "write_off") && (quantity < 1 || quantity > 100000)) return toolError(`For ${kind}, quantity must be a whole number from 1 to 100000.`);
      if (kind === "adjust" && (quantity === 0 || Math.abs(quantity) > 100000)) return toolError("For adjust, quantity is the change: from -100000 to 100000, not 0.");
      if (kind === "count" && quantity < 0) return toolError("For count, quantity is how many were counted: 0 or more.");
      if ((kind === "adjust" || kind === "write_off") && !args.reason) return toolError(`A reason is required for ${kind}, such as "found 2 boxes damaged". Nothing was recorded.`);
      if (kind === "write_off") {
        if (!isAdmin(tenant)) return managersOnly("write off stock");
        const stop = await confirm(ctx, { tool: "record_stock_movement", args, summary: `Write off ${quantity} of ${code} (${quoted(args.reason ?? "")}). This takes them out of stock for good.`, word: code });
        if (stop) return stop;
      }
      const result = await write((query) => recordMovement(query, orgId, userId, { sku: code, kind, quantity, reason: args.reason ?? null, requestRef: args.request_ref }));
      if (!result.ok) {
        const reasons = {
          unknown_sku: `No product with SKU ${code} in this company. Find SKUs with list_stock.`,
          inactive: `${code} is no longer active. A manager can reactivate it with upsert_product.`,
          ref_reused: "This request_ref was already used for a different movement. Use a new random request_ref for a new movement.",
          not_enough: `Only ${"on_hand" in result ? result.on_hand : 0} of ${code} on hand, so this would take stock below zero. Check the number, or record a count first.`,
        } as const;
        return toolError(`${reasons[result.reason]} Nothing was recorded.`);
      }
      const { ok: _ok, ...shown } = result;
      const text = result.replayed
        ? `Already recorded earlier with this request_ref; nothing new was recorded. ${code} has ${result.on_hand} on hand.`
        : result.quantity_change === 0
          ? `The count matches: ${code} has ${result.on_hand} on hand. Nothing to record.`
          : `Recorded ${kind} ${result.quantity_change > 0 ? "+" : ""}${result.quantity_change} for ${code}. Now ${result.on_hand} on hand${result.low ? ": LOW, at or below its reorder point. Consider open_reorder_form." : "."}`;
      return answer(text, shown);
    }),
  );

  // ---- Catalog (managers) --------------------------------------------------------------

  const productInput = strict(
    "upsert_product",
    {
      sku,
      name: z.string().trim().min(1).max(120).optional().describe("Required for a new product."),
      unit: z.string().trim().min(1).max(20).optional().describe("Such as each, box or kg. Defaults to each."),
      unit_cost: moneyIn.optional().describe("Cost per unit, such as 4.50. Required for a new product."),
      reorder_point: z.number().int().min(0).max(1000000).optional().describe("Reorder when stock on hand is at or below this."),
      reorder_qty: z.number().int().min(1).max(100000).optional().describe("How many to reorder each time."),
      supplier: supplierName.nullable().optional().describe("The preferred supplier's name; null removes it."),
      active: z.boolean().optional().describe("false stops it being sold or ordered, keeping its history."),
    },
    "sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier and active",
  );
  server.registerTool(
    "upsert_product",
    {
      scopeChallenge: scopeFor("upsert_product"),
      title: "Add or edit a product",
      description: "Adds a product to this company's catalog, or changes one, by SKU: only the fields given change. Managers only. Stock on hand is never set here; record movements for that.",
      inputSchema: productInput,
      outputSchema: z.object({ created: z.boolean(), product: stockItem }),
      annotations: WRITE_SAME_AGAIN,
    },
    writes("upsert_product", async (args: z.infer<typeof productInput>) => {
      if (!isAdmin(tenant)) return managersOnly("change the catalog");
      const { sku: given, unit_cost, ...rest } = args;
      const saved = await write((query) => upsertProduct(query, orgId, { ...rest, sku: upper(given), unit_cost: unit_cost === undefined ? undefined : Number(unit_cost).toFixed(2) }));
      if (!saved.ok) return toolError(saved.reason === "unknown_supplier" ? `No supplier named ${quoted(args.supplier ?? "")} in this company. Add it first with upsert_supplier. Nothing was saved.` : "A new product needs a name and a unit_cost. Nothing was saved.");
      const { currency } = await read((query) => readSettings(query, orgId));
      return answer(`${saved.created ? "Added" : "Updated"}: ${stockLine(saved.product, currency).slice(2)}`, { created: saved.created, product: saved.product });
    }),
  );

  const supplierInput = strict(
    "upsert_supplier",
    {
      name: supplierName.describe("The supplier's name: finds an existing one whatever its case, or adds a new one."),
      email: z.email().max(254).nullable().optional(),
      phone: z.string().trim().min(3).max(40).nullable().optional(),
      lead_time_days: z.number().int().min(0).max(365).optional().describe("Days from order to delivery. Defaults to 7 for a new supplier."),
      payment_terms: z.string().trim().min(1).max(80).nullable().optional().describe("Such as Net 30."),
    },
    "name, email, phone, lead_time_days and payment_terms",
  );
  server.registerTool(
    "upsert_supplier",
    {
      scopeChallenge: scopeFor("upsert_supplier"),
      title: "Add or edit a supplier",
      description: "Adds a supplier to this company, or changes one found by name: only the fields given change, and null clears a contact field. Managers only.",
      inputSchema: supplierInput,
      outputSchema: z.object({ created: z.boolean(), name: z.string() }),
      annotations: WRITE_SAME_AGAIN,
    },
    writes("upsert_supplier", async (args: z.infer<typeof supplierInput>) => {
      if (!isAdmin(tenant)) return managersOnly("change suppliers");
      const saved = await write((query) => upsertSupplier(query, orgId, args));
      return answer(`${saved.created ? "Added" : "Updated"} supplier ${quoted(saved.name)}.`, saved);
    }),
  );

  // ---- Company settings --------------------------------------------------------------

  server.registerTool(
    "get_company_settings",
    {
      scopeChallenge: scopeFor("get_company_settings"),
      title: "Get the company's inventory settings",
      description: "This company's inventory settings: currency, how many hours an order may wait for approval before managers are reminded, and how many days past its expected date a delivery is overdue.",
      inputSchema: strict("get_company_settings", {}, "no arguments"),
      outputSchema: settingsOutput,
      annotations: READ,
    },
    reads("get_company_settings", async () => {
      const settings = await read((query) => readSettings(query, orgId));
      return answer(`Currency ${settings.currency}; approval reminders every ${settings.approval_reminder_hours} h; deliveries overdue ${settings.delivery_grace_days} day(s) after the expected date.`, settings);
    }),
  );

  const settingsInput = strict(
    "update_company_settings",
    {
      currency: z.string().regex(/^[A-Z]{3}$/, "currency must be a three-letter code such as USD or PKR.").optional(),
      approval_reminder_hours: z.number().int().min(1).max(168).optional(),
      delivery_grace_days: z.number().int().min(0).max(30).optional(),
    },
    "currency, approval_reminder_hours and delivery_grace_days",
  );
  server.registerTool(
    "update_company_settings",
    {
      scopeChallenge: scopeFor("update_company_settings"),
      title: "Update the company's inventory settings",
      description: "Changes this company's inventory settings; only the fields given change. Managers only. The currency is a label for amounts: it does not convert them. New reminder times apply from each order's next wait.",
      inputSchema: settingsInput,
      outputSchema: settingsOutput,
      annotations: WRITE_SAME_AGAIN,
    },
    writes("update_company_settings", async (args: z.infer<typeof settingsInput>) => {
      if (!isAdmin(tenant)) return managersOnly("change the company's settings");
      if (args.currency === undefined && args.approval_reminder_hours === undefined && args.delivery_grace_days === undefined) return toolError("Give at least one setting to change. Nothing was changed.");
      const settings = await write((query) => updateSettings(query, orgId, args));
      return answer(`Saved. Currency ${settings.currency}; approval reminders every ${settings.approval_reminder_hours} h; deliveries overdue ${settings.delivery_grace_days} day(s) after the expected date.`, settings);
    }),
  );
}
