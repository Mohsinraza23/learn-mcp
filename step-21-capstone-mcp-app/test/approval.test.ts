import { env } from "cloudflare:workers";
import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { neonDatabase } from "../src/db";
import { advance } from "../src/inventory/approval";
import { tenantRouter } from "../src/tenant-router";
import { ownerRows, ownerWrite } from "./owner";
import { call, colleague, newCompany, ok, removeMember, setRole, stockUp, submitA4Order, type User } from "./people";

// The purchase-order approval Workflow (step 21, extra 2), run by the local
// Workflows engine. introspectWorkflow() lets a test find the instance a
// tool started, wait for its steps, and force a wait to time out or a step
// to fail once (to open the window in which a role changes).

const LONG = 120_000;

async function submitted(introspector: WorkflowIntrospector, staff: User) {
  const number = await submitA4Order(staff);
  const [instance] = await introspector.get();
  if (!instance) throw new Error("submit_po_draft started no Workflow instance");
  await instance.waitForStepResult({ name: "check start" });
  return { number, instance };
}

const orderRow = async (orgId: string, number: string) =>
  (
    await ownerRows<{ po_id: string; status: string; decided_by: string | null; end_reason: string | null; expected_on: string | null; days_out: number | null }>(
      "SELECT po_id::text, status, decided_by, end_reason, expected_on::text, (expected_on - current_date) AS days_out FROM purchase_orders WHERE org_id = $1 AND po_number = $2",
      [orgId, number],
    )
  )[0];

const auditRows = (orgId: string, action: string) =>
  ownerRows<{ actor: string; outcome: string; detail: string | null }>("SELECT actor, outcome, detail FROM audit_log WHERE org_id = $1 AND action = $2 ORDER BY at", [orgId, action]);

async function team() {
  const owner = await newCompany();
  await stockUp(owner);
  return { owner, staff: await colleague(owner, "member") };
}

describe("an order from submit to delivery", () => {
  it("waits for a manager, is sent with the supplier's lead time, and closes on delivery", async () => {
    const { owner, staff } = await team();
    const introspector = await introspectWorkflow(env.PO_APPROVAL);
    try {
      const { number, instance } = await submitted(introspector, staff);
      expect((await orderRow(owner.orgId, number))?.status).toBe("pending_approval");

      const approved = await ok(owner, "decide_purchase_order", { po_number: number, decision: "approve" });
      expect(approved.content[0]?.text).toMatch(/^Approved/);
      await instance.waitForStepResult({ name: "after decision wait 1" });
      expect(await orderRow(owner.orgId, number)).toMatchObject({ status: "sent", days_out: 3 });
      expect(await auditRows(owner.orgId, "job:po_send")).toEqual([{ actor: staff.userId, outcome: "ok", detail: null }]);

      const received = await ok(staff, "confirm_delivery", { po_number: number });
      expect(received.structuredContent?.order).toMatchObject({ status: "received" });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "received" });

      // 12 in stock + 40 received; confirming again adds nothing.
      expect((await ok(staff, "get_product", { sku: "A4-BOX" })).structuredContent?.product.on_hand).toBe(52);
      expect((await ok(staff, "confirm_delivery", { po_number: number })).content[0]?.text).toMatch(/^Already received/);
      expect((await ok(staff, "get_product", { sku: "A4-BOX" })).structuredContent?.product.on_hand).toBe(52);
    } finally {
      await introspector.dispose();
    }
  }, LONG);

  it("reminds managers when nobody decides in time, and resolves the reminder once they do", async () => {
    const { owner, staff } = await team();
    const introspector = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await introspector.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait for decision 1" });
      });
      const { number, instance } = await submitted(introspector, staff);
      await instance.waitForStepResult({ name: "after decision wait 1" });

      const waiting = await ok(owner, "get_purchase_order", { po_number: number });
      expect(waiting.structuredContent?.order.reminders).toEqual([{ kind: "approval_overdue", since: expect.any(String), times: 1 }]);
      expect((await ok(owner, "get_inventory_kpis")).structuredContent).toMatchObject({ open_reminders: 1, awaiting_approval: 1 });
      // No person stood behind the reminder: the run's service identity did it.
      expect(await auditRows(owner.orgId, "job:po_approval_overdue")).toEqual([{ actor: "service:approval-run", outcome: "ok", detail: null }]);

      await ok(owner, "decide_purchase_order", { po_number: number, decision: "approve" });
      await instance.waitForStepResult({ name: "after decision wait 2" });
      const sent = await ok(owner, "get_purchase_order", { po_number: number });
      expect(sent.structuredContent?.order).toMatchObject({ status: "sent", reminders: [] });
    } finally {
      await introspector.dispose();
    }
  }, LONG);

  it("ends the run when an order is rejected", async () => {
    const { owner, staff } = await team();
    const introspector = await introspectWorkflow(env.PO_APPROVAL);
    try {
      const { number, instance } = await submitted(introspector, staff);
      await ok(owner, "decide_purchase_order", { po_number: number, decision: "reject" });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "rejected" });
      expect((await call(owner, "decide_purchase_order", { po_number: number, decision: "approve" })).content[0]?.text).toMatch(/is rejected, so it can't be decided/);
    } finally {
      await introspector.dispose();
    }
  }, LONG);

  it("ends the run when a sent order is cancelled", async () => {
    const { owner, staff } = await team();
    const introspector = await introspectWorkflow(env.PO_APPROVAL);
    try {
      const { number, instance } = await submitted(introspector, staff);
      await ok(owner, "decide_purchase_order", { po_number: number, decision: "approve" });
      await instance.waitForStepResult({ name: "after decision wait 1" });
      await ok(owner, "cancel_purchase_order", { po_number: number });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "cancelled" });
      expect(await orderRow(owner.orgId, number)).toMatchObject({ status: "cancelled", end_reason: "cancelled_by_manager" });
    } finally {
      await introspector.dispose();
    }
  }, LONG);
});

// ---- Authority at run time ----------------------------------------------------------
//
// The first try of a step fails (as if Neon were waking up), so the real step
// runs on the retry a few seconds later. The test changes a role in that gap.

describe("authority is re-checked right before the consequential action", () => {
  it("an approver demoted to staff between approving and sending: the order is not sent, and waits again", async () => {
    const { owner, staff } = await team();
    const approver = await colleague(owner, "admin");
    const introspector = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "after decision wait 1" }, new Error("Connection terminated unexpectedly"), 1);
      });
      const { number, instance } = await submitted(introspector, staff);
      await ok(approver, "decide_purchase_order", { po_number: number, decision: "approve" });
      await setRole(approver, "member");

      await instance.waitForStepResult({ name: "after decision wait 1" });
      expect(await orderRow(owner.orgId, number)).toMatchObject({ status: "pending_approval", decided_by: null });
      expect(await auditRows(owner.orgId, "job:po_send")).toEqual([{ actor: staff.userId, outcome: "refused", detail: "not_an_admin" }]);

      // A manager who still is one can approve it now.
      await ok(owner, "decide_purchase_order", { po_number: number, decision: "approve" });
      await instance.waitForStepResult({ name: "after decision wait 2" });
      expect((await orderRow(owner.orgId, number))?.status).toBe("sent");
    } finally {
      await introspector.dispose();
    }
  }, LONG);

  it("the person who submitted it removed before the run starts: the order is cancelled, not sent for approval", async () => {
    const { owner, staff } = await team();
    const introspector = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "check start" }, new Error("Connection terminated unexpectedly"), 1);
      });
      const number = await submitA4Order(staff);
      await removeMember(staff);
      const [instance] = await introspector.get();
      if (!instance) throw new Error("no instance");
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "cancelled" });
      expect(await orderRow(owner.orgId, number)).toMatchObject({ status: "cancelled", end_reason: "starter_removed" });
      expect(await auditRows(owner.orgId, "job:po_approval_start")).toEqual([{ actor: staff.userId, outcome: "refused", detail: "not_a_member" }]);
    } finally {
      await introspector.dispose();
    }
  }, LONG);
});

describe("late deliveries", () => {
  it("a sent order past its expected date plus grace raises one delivery reminder, raised again each day", async () => {
    const { owner, staff } = await team();
    const introspector = await introspectWorkflow(env.PO_APPROVAL);
    let number = "";
    try {
      const run = await submitted(introspector, staff);
      number = run.number;
      await ok(owner, "decide_purchase_order", { po_number: number, decision: "approve" });
      await run.instance.waitForStepResult({ name: "after decision wait 1" });
    } finally {
      await introspector.dispose();
    }
    const row = await orderRow(owner.orgId, number);
    if (!row) throw new Error("no order");
    await ownerWrite("UPDATE purchase_orders SET expected_on = current_date - 5 WHERE org_id = $1 AND po_id = $2", [owner.orgId, row.po_id]);

    // The step itself, as the run calls it after a daily wait times out.
    const deps = { authDb: env.AUTH_DB, database: tenantRouter(neonDatabase(env.HYPERDRIVE.connectionString), new Map()) };
    const params = { envelope: { orgId: owner.orgId, userId: staff.userId, requestId: "test-late" }, poId: row.po_id };
    expect(await advance(deps, params, "delivery_overdue")).toMatchObject({ phase: "delivery", overdue: true });
    await advance(deps, params, "delivery_overdue");

    const order = await ok(staff, "list_purchase_orders", { status: "sent" });
    expect(order.structuredContent?.orders[0]).toMatchObject({ late: true, open_reminders: 1 });
    const card = await ok(staff, "get_purchase_order", { po_number: number });
    expect(card.structuredContent?.order.reminders).toEqual([{ kind: "delivery_overdue", since: expect.any(String), times: 2 }]);
    expect((await ok(owner, "get_inventory_kpis")).structuredContent?.late_deliveries).toBe(1);
  }, LONG);
});

