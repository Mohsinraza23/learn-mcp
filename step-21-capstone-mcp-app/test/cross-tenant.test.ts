import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { neonDatabase } from "../src/db";
import { ownerRows } from "./owner";
import { call, colleague, newCompany, ok, ref, stockUp, submitA4Order, type User } from "./people";

// Tenant isolation for Stockroom Inventory (step 21). A leak between
// companies fails the step outright (SUBMITTING.md), so this suite checks it
// at both levels:
// 1. Through /mcp, as a real user of company B: no tool shows, changes or even
//    confirms the existence of company A's products, orders or draft.
// 2. In Postgres, as the connector role the Worker uses: row-level security
//    is forced on every business table, the view runs as the caller, keys
//    can't point across companies, and nothing can be deleted.

const LONG = 120_000;

// Company A with a catalog, an order waiting for approval, and a draft; and
// company B, empty, with its own manager and staff.
async function twoCompanies() {
  const a = await newCompany();
  await stockUp(a);
  const aStaff = await colleague(a, "member");
  const aOrder = await submitA4Order(aStaff);
  await ok(aStaff, "add_to_po_draft", { lines: [{ sku: "PEN-BLK", quantity: 7 }] });
  const b = await newCompany();
  const bStaff = await colleague(b, "member");
  return { a, aStaff, aOrder, b, bStaff };
}

const aOrderStatus = async (a: User, number: string) =>
  (await ownerRows<{ status: string }>("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_number = $2", [a.orgId, number]))[0]?.status;

describe("through the tools, company B sees nothing of company A", () => {
  it("reads: stock, products, suppliers, key figures, orders and the reorder form are empty for B", async () => {
    const { aOrder, b } = await twoCompanies();
    expect((await ok(b, "list_stock")).structuredContent).toMatchObject({ items: [], matching: 0 });
    expect((await call(b, "get_product", { sku: "A4-BOX" })).content[0]?.text).toMatch(/^No product with SKU A4-BOX in this company/);
    expect((await ok(b, "list_suppliers")).structuredContent).toMatchObject({ suppliers: [], total: 0 });
    expect((await ok(b, "get_inventory_kpis")).structuredContent).toMatchObject({ products: 0, stock_value: "0.00", open_pos: 0, low_items: [] });
    expect((await ok(b, "list_purchase_orders")).structuredContent?.orders).toEqual([]);
    expect((await call(b, "get_purchase_order", { po_number: aOrder })).content[0]?.text).toMatch(/^No purchase order PO-00001 in this company/);
    expect((await ok(b, "open_reorder_form")).structuredContent).toMatchObject({ items: [], suppliers: [] });
  }, LONG);

  it("writes: B's manager can't decide, cancel or receive A's order, and A's order is untouched", async () => {
    const { a, aOrder, b, bStaff } = await twoCompanies();
    for (const [user, tool, args] of [
      [b, "decide_purchase_order", { po_number: aOrder, decision: "approve" }],
      [b, "cancel_purchase_order", { po_number: aOrder }],
      [bStaff, "confirm_delivery", { po_number: aOrder }],
    ] as const) {
      const refused = await call(user, tool, args);
      expect(refused.isError, tool).toBe(true);
      expect(refused.content[0]?.text, tool).toMatch(/No purchase order PO-00001 in this company/);
    }
    expect(await aOrderStatus(a, aOrder)).toBe("pending_approval");

    // Movements and drafts by SKU find nothing of A's either.
    expect((await call(bStaff, "record_stock_movement", { sku: "A4-BOX", kind: "sale", quantity: 1, request_ref: ref() })).content[0]?.text).toMatch(/^No product with SKU A4-BOX/);
    expect((await call(bStaff, "add_to_po_draft", { lines: [{ sku: "PEN-BLK", quantity: 1 }] })).content[0]?.text).toMatch(/^No product with SKU PEN-BLK/);
    expect((await call(bStaff, "add_to_po_draft", { lines: [{ sku: "A4-BOX", quantity: 1 }], supplier: "Paper Co" })).isError).toBe(true);
  }, LONG);

  it("the same SKU, supplier name and order number in two companies are two separate things", async () => {
    const { a, aOrder, b } = await twoCompanies();
    await ok(b, "upsert_supplier", { name: "Paper Co", lead_time_days: 9 });
    await ok(b, "upsert_product", { sku: "A4-BOX", name: "B's own paper", unit_cost: "99.00", supplier: "Paper Co" });
    await ok(b, "record_stock_movement", { sku: "A4-BOX", kind: "receive", quantity: 3, request_ref: ref() });
    await ok(b, "add_to_po_draft", { lines: [{ sku: "A4-BOX", quantity: 1 }] });
    const bOrder = await ok(b, "submit_po_draft");
    // B's first order is PO-00001 too: each company counts its own.
    expect(bOrder.structuredContent?.order).toMatchObject({ po_number: aOrder, total: "99.00", supplier_lead_time_days: 9 });

    expect((await ok(a, "get_product", { sku: "A4-BOX" })).structuredContent?.product).toMatchObject({ name: "A4 paper, box of 5 reams", on_hand: 12, unit_cost: "24.50" });
    expect((await ok(b, "get_product", { sku: "A4-BOX" })).structuredContent?.product).toMatchObject({ name: "B's own paper", on_hand: 3 });
    expect((await ok(a, "get_purchase_order", { po_number: aOrder })).structuredContent?.order.total).toBe("980.00");

    // B's approval of its own PO-00001 leaves A's PO-00001 waiting.
    await ok(b, "decide_purchase_order", { po_number: aOrder, decision: "reject" });
    expect(await aOrderStatus(a, aOrder)).toBe("pending_approval");
  }, LONG);

  it("drafts: a person in B never sees A's draft, which stays as it was", async () => {
    const { aStaff, bStaff } = await twoCompanies();
    expect((await ok(bStaff, "view_po_draft")).structuredContent?.draft.empty).toBe(true);
    expect((await ok(aStaff, "view_po_draft")).structuredContent?.draft.lines.map((l: { sku: string; quantity: number }) => [l.sku, l.quantity])).toEqual([["PEN-BLK", 7]]);
  }, LONG);

  it("the audit log of each company holds only its own calls", async () => {
    const { a, b } = await twoCompanies();
    await ok(b, "list_stock");
    // Audit rows are written after the answer (waitUntil): wait for them.
    let rows: { org_id: string; actor: string }[] = [];
    for (let tries = 0; tries < 40 && rows.length === 0; tries++) {
      await scheduler.wait(250);
      rows = await ownerRows<{ org_id: string; actor: string }>("SELECT org_id, actor FROM audit_log WHERE actor = $1", [b.userId]);
    }
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.org_id === b.orgId)).toBe(true);
    const listed = await ok(a, "list_audit_log", { limit: 50 });
    expect(JSON.stringify(listed.structuredContent)).not.toContain(b.userId);
  }, LONG);
});

// ---- In the database, as the Worker's connector role -----------------------------

const BUSINESS_TABLES = ["suppliers", "products", "po_counters", "purchase_orders", "purchase_order_lines", "stock_movements", "po_reminders", "company_settings", "audit_log"];
const connector = () => neonDatabase(env.HYPERDRIVE.connectionString);

describe("in Postgres, as stockroom_app", () => {
  it("forces row-level security on every business table, and the stock view runs with the caller's rights", async () => {
    const tables = await ownerRows<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> 'schema_migrations'",
    );
    // Every table in the schema is a business table: a new one must join this list (and get its policy).
    expect(tables.map((t) => t.relname).sort()).toEqual([...BUSINESS_TABLES].sort());
    for (const table of tables) expect(table, table.relname).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });

    const [view] = await ownerRows<{ reloptions: string[] | null }>("SELECT reloptions FROM pg_class WHERE relname = 'stock_levels'");
    expect(view?.reloptions).toContain("security_invoker=true");
  });

  it("reads only the current company's rows, in every table and the view", async () => {
    const { a, b } = await twoCompanies();
    for (const table of [...BUSINESS_TABLES, "stock_levels"]) {
      const seen = await connector().forTenant({ orgId: b.orgId }, (query) => query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.orgId]));
      expect(seen[0]?.n, table).toBe(0);
      const own = await connector().forTenant({ orgId: a.orgId }, (query) => query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.orgId]));
      if (table !== "po_reminders" && table !== "company_settings") expect(own[0]?.n, table).toBeGreaterThan(0);
    }
  }, LONG);

  it("refuses to write a row for another company, and a key can't point at another company's row", async () => {
    const { a, b } = await twoCompanies();
    // WITH CHECK: as B, a row labelled A is refused.
    await expect(
      connector().forTenant({ orgId: b.orgId }, (query) => query("INSERT INTO suppliers (org_id, name) VALUES ($1, 'Planted')", [a.orgId]), { write: true }),
    ).rejects.toMatchObject({ code: "42501" });

    // As B, a product naming A's supplier by its real ID: the foreign key
    // includes org_id, so (B, A's supplier ID) doesn't exist.
    const [aSupplier] = await ownerRows<{ supplier_id: string }>("SELECT supplier_id::text FROM suppliers WHERE org_id = $1 LIMIT 1", [a.orgId]);
    await expect(
      connector().forTenant(
        { orgId: b.orgId },
        (query) => query("INSERT INTO products (org_id, sku, name, unit_cost, preferred_supplier_id) VALUES ($1, 'X-1', 'x', 1, $2)", [b.orgId, aSupplier?.supplier_id]),
        { write: true },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // And an UPDATE as B touches none of A's rows.
    const changed = await connector().forTenant({ orgId: b.orgId }, (query) => query("UPDATE products SET name = 'hijacked' WHERE org_id = $1 RETURNING sku", [a.orgId]), { write: true });
    expect(changed).toEqual([]);
  }, LONG);

  it("can't delete or truncate anything, and has no power to bypass row-level security", async () => {
    const privileges = await ownerRows<{ table_name: string; can_delete: boolean; can_truncate: boolean }>(
      `SELECT t AS table_name, has_table_privilege('stockroom_app', 'public.' || t, 'DELETE') AS can_delete,
              has_table_privilege('stockroom_app', 'public.' || t, 'TRUNCATE') AS can_truncate
         FROM unnest($1::text[]) AS t`,
      [BUSINESS_TABLES],
    );
    for (const row of privileges) expect(row, row.table_name).toMatchObject({ can_delete: false, can_truncate: false });
    const [role] = await ownerRows<{ rolbypassrls: boolean; rolsuper: boolean }>("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'stockroom_app'");
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false });
  });
});
