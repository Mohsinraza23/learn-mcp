import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { z } from "zod";
import { type AuditDetail, type AuditOutcome, jobEntry, SERVICE, writeAudit } from "../audit";
import { currentRole, routedTenant } from "../authority";
import { describeError, neonDatabase, type Query } from "../db";
import { isAdmin, tenantEnvelopeSchema, type TenantEnvelope } from "../tenant";
import { dedicatedDatabasesFrom, tenantRouter, type TenantDatabase } from "../tenant-router";
import { endOrder, markSent, orderState, raiseReminder, revertApproval, type OrderState } from "./store";

// The purchase-order approval run (step 21, extra 2 in NOTES.md, section 6).
// One Workflow instance per order, started by submit_po_draft, with the order's
// ID as its instance ID. It waits days without costing anything: a sleeping
// wait is not billed.
//
//   check start ─► wait for decision N ─(timeout)─► remind (approval_overdue) ─┐
//                        │ event                                              │
//                        ▼                                                    │
//                  after decision N: re-read the order in Neon ◄──────────────┘
//                   approved ─► re-check the APPROVER's role now ─► sent
//                   (demoted or removed: the approval no longer stands, wait again)
//                   rejected / cancelled ─► done
//   sent ─► wait for delivery N ─(past expected date + grace)─► remind (delivery_overdue), daily
//                        │ event: received or cancelled ─► done
//
// The run never trusts its event's payload for what happened: Neon is the
// source of truth, and an event only says "look again". So a lost event costs
// at most one reminder period, and a forged or repeated one changes nothing.
//
// Tenancy: every run carries the tenant envelope (orgId, userId, requestId) of
// the request that submitted the order, and each step re-reads what it needs.
// The order's starter must still be a member when the run begins, and the
// approver must still be an owner or admin right before the order is sent
// (AGENTS.md, "Authority at run time"). Reminders and expiry have no person
// behind them: they run as SERVICE.approvalRun, and the audit log says so.

export const APPROVAL_EVENT = "po_changed";
export const MAX_APPROVAL_REMINDERS = 14;
export const MAX_DELIVERY_REMINDERS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export const approvalParamsSchema = z.object({ envelope: tenantEnvelopeSchema, poId: z.uuid() });
export type ApprovalParams = z.infer<typeof approvalParamsSchema>;

// Each database step: retried with a growing pause, so a Neon compute waking
// up or a dropped connection doesn't end the run.
const DATABASE_STEP: WorkflowStepConfig = { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" };

type Phase =
  | { phase: "approval"; waitMs: number }
  | { phase: "delivery"; waitMs: number; overdue: boolean }
  | { phase: "done"; status: string };

export type ApprovalOutcome = { status: string };

interface StepDeps {
  authDb: D1Database;
  database: TenantDatabase;
}

export class PurchaseApprovalWorkflow extends WorkflowEntrypoint<Env, ApprovalParams> {
  async run(event: Readonly<WorkflowEvent<ApprovalParams>>, step: WorkflowStep): Promise<ApprovalOutcome> {
    const params = approvalParamsSchema.parse(event.payload);
    const deps = (): StepDeps => ({
      authDb: this.env.AUTH_DB,
      database: tenantRouter(neonDatabase(this.env.HYPERDRIVE.connectionString), dedicatedDatabasesFrom(this.env)),
    });

    let state = await step.do("check start", DATABASE_STEP, () => checkStart(deps(), params));
    let approvalRound = 0;
    let deliveryRound = 0;
    while (state.phase !== "done") {
      if (state.phase === "approval") {
        approvalRound += 1;
        if (approvalRound > MAX_APPROVAL_REMINDERS) {
          state = await step.do("expire approval", DATABASE_STEP, () => expire(deps(), params));
          continue;
        }
        const woke = await waitForChange(step, `wait for decision ${approvalRound}`, state.waitMs);
        state = await step.do(`after decision wait ${approvalRound}`, DATABASE_STEP, () => advance(deps(), params, woke ? null : "approval_overdue"));
      } else {
        deliveryRound += 1;
        if (deliveryRound > MAX_DELIVERY_REMINDERS) return { status: "stopped_watching" };
        const woke = await waitForChange(step, `wait for delivery ${deliveryRound}`, state.waitMs);
        // A timeout before the due time only means "look again"; after it, remind.
        const remind = !woke && state.overdue ? "delivery_overdue" : null;
        state = await step.do(`after delivery wait ${deliveryRound}`, DATABASE_STEP, () => advance(deps(), params, remind));
      }
    }
    return { status: state.status };
  }
}

// True if an event came, false on timeout.
async function waitForChange(step: WorkflowStep, name: string, waitMs: number): Promise<boolean> {
  try {
    await step.waitForEvent(name, { type: APPROVAL_EVENT, timeout: Math.max(1_000, Math.round(waitMs)) });
    return true;
  } catch {
    return false;
  }
}

// ---- The steps -------------------------------------------------------------------
//
// Exported for the tests. Each one opens its own transaction(s) for the
// order's company, through the tenant router, as the tools do.

export async function checkStart(deps: StepDeps, params: ApprovalParams): Promise<Phase> {
  const { envelope, poId } = params;
  const tenant = await routedTenant(deps.authDb, envelope.orgId);
  const role = await currentRole(deps.authDb, envelope);
  if (role === null) {
    // The person who submitted it has left the company: nobody stands behind
    // the order any more, so it is cancelled rather than sent for approval.
    await deps.database.forTenant(tenant, async (query) => {
      if (await endOrder(query, envelope.orgId, poId, SERVICE.approvalRun, "starter_removed")) {
        await audit(query, envelope, "po_approval_start", "refused", "not_a_member");
      }
    }, { write: true });
    return { phase: "done", status: "cancelled" };
  }
  return deps.database.forTenant(tenant, async (query) => phaseOf(await orderState(query, envelope.orgId, poId)));
}

// Re-reads the order and does what its status calls for. `remind` is the
// reminder to raise if nothing has changed (the wait timed out).
export async function advance(deps: StepDeps, params: ApprovalParams, remind: "approval_overdue" | "delivery_overdue" | null): Promise<Phase> {
  const { envelope, poId } = params;
  const tenant = await routedTenant(deps.authDb, envelope.orgId);
  const before = await deps.database.forTenant(tenant, (query) => orderState(query, envelope.orgId, poId));
  if (before === null) return { phase: "done", status: "missing" };

  if (before.status === "approved") {
    // The consequential action: sending the order commits the company's money.
    // Re-check, right now, that whoever approved it still may.
    const role = before.decidedBy === null ? null : await currentRole(deps.authDb, { orgId: envelope.orgId, userId: before.decidedBy });
    const stillManager = role !== null && isAdmin({ role });
    return deps.database.forTenant(tenant, async (query) => {
      if (stillManager) {
        if (await markSent(query, envelope.orgId, poId)) await audit(query, envelope, "po_send", "ok");
      } else if (await revertApproval(query, envelope.orgId, poId)) {
        await audit(query, envelope, "po_send", "refused", role === null ? "not_a_member" : "not_an_admin");
      }
      return phaseOf(await orderState(query, envelope.orgId, poId));
    }, { write: true });
  }

  const due = remind === "approval_overdue" ? before.status === "pending_approval" : remind === "delivery_overdue" ? before.status === "sent" : false;
  if (!due) return phaseOf(before);
  return deps.database.forTenant(tenant, async (query) => {
    await raiseReminder(query, envelope.orgId, poId, remind as "approval_overdue" | "delivery_overdue");
    await audit(query, envelope, `po_${remind}`, "ok", null, SERVICE.approvalRun);
    return phaseOf(await orderState(query, envelope.orgId, poId));
  }, { write: true });
}

async function expire(deps: StepDeps, params: ApprovalParams): Promise<Phase> {
  const { envelope, poId } = params;
  const tenant = await routedTenant(deps.authDb, envelope.orgId);
  return deps.database.forTenant(tenant, async (query) => {
    if (await endOrder(query, envelope.orgId, poId, SERVICE.approvalRun, "approval_expired")) {
      await audit(query, envelope, "po_approval_expired", "ok", null, SERVICE.approvalRun);
    }
    return phaseOf(await orderState(query, envelope.orgId, poId));
  }, { write: true });
}

// What to wait for next, from the order's status. Called only inside a step,
// so its answer (and the Date.now() in it) is saved with the step: a run that
// is replayed after a restart waits the same time, not a recomputed one.
function phaseOf(state: OrderState | null): Phase {
  if (state === null) return { phase: "done", status: "missing" };
  switch (state.status) {
    case "pending_approval":
      return { phase: "approval", waitMs: state.approvalHours * 60 * 60 * 1000 };
    case "approved":
      // Decided but not yet sent: look again soon (the send step runs then).
      return { phase: "approval", waitMs: 1_000 };
    case "sent": {
      const untilDue = (state.dueAtMs ?? Date.now()) - Date.now();
      return untilDue > 0 ? { phase: "delivery", waitMs: untilDue, overdue: false } : { phase: "delivery", waitMs: DAY_MS, overdue: true };
    }
    default:
      return { phase: "done", status: state.status };
  }
}

async function audit(query: Query, envelope: TenantEnvelope, job: string, outcome: AuditOutcome, detail: AuditDetail | null = null, actor?: string): Promise<void> {
  const entry = jobEntry(envelope, job, outcome, detail ?? undefined);
  await writeAudit(query, envelope.orgId, actor ? { ...entry, actor } : entry);
}

// ---- How tools start and wake runs ---------------------------------------------

export interface ApprovalRuns {
  // Starts the run for a new order. Starting it again (a retried submit) is
  // not an error: the run already exists.
  start(params: ApprovalParams): Promise<void>;
  // Tells the order's run to look again. False if it couldn't be reached; the
  // order is still right in Neon, and the run finds the change at its next
  // reminder at the latest.
  notify(poId: string, envelope: TenantEnvelope): Promise<boolean>;
}

export const instanceIdOf = (poId: string) => `po-${poId}`;

export function approvalRunsFrom(binding: Workflow<ApprovalParams>): ApprovalRuns {
  return {
    async start(params) {
      try {
        await binding.create({ id: instanceIdOf(params.poId), params });
      } catch (error) {
        // Already started: fine. Anything else is a real failure.
        const existing = await binding.get(instanceIdOf(params.poId)).catch(() => null);
        if (!existing) throw error;
      }
    },
    async notify(poId, envelope) {
      try {
        const instance = await binding.get(instanceIdOf(poId));
        await instance.sendEvent({ type: APPROVAL_EVENT, payload: { requestId: envelope.requestId } });
        return true;
      } catch (error) {
        console.warn({ event: "approval_notify_failed", requestId: envelope.requestId, orgId: envelope.orgId, userId: envelope.userId, error: describeError(error) });
        return false;
      }
    },
  };
}
