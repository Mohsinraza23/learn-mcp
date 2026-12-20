import { announceEvents, type EventQueue } from "../events/messages";
import { createOrderWithEvents } from "../events/store";
import { DuplicateOrderRefError, OrderInputError, readOrder, type NewOrder } from "../sales/create-order";
import { todayUtc, type CreateOrderOutput } from "../sales/schema";
import { tenantEnvelope, type TenantContext } from "../tenant";
import type { TenantDatabase } from "../tenant-router";
import { type Confirm, NotConfirmed } from "../confirm";
import type { UserStateApi } from "../user-state";

export type SubmitOutcome = { ok: true; order: CreateOrderOutput; alreadySaved: boolean } | { ok: false; message: string } | { ok: false; answer: NotConfirmed["answer"] };

// submit_draft: turns the user's draft into an order in Neon, exactly once.
//
// How it avoids creating the order twice, even when a call fails after the
// order is saved (the reply is lost, or clearing the draft fails):
// 1. beginSubmit locks the draft and fixes its order number. Every retry gets
//    the same number until the draft is cleared.
// 2. createOrder saves the order and its lines in one transaction. Neon's
//    UNIQUE (org_id, order_ref) refuses a second order with that number, even
//    when two submits run at the same moment.
// 3. If the number is already taken and that order is this draft (same
//    customer, same lines), an earlier call saved it: report it as saved.
// 4. Only then is the draft cleared. The worst case is a draft left behind,
//    which the next submit_draft finishes, never a second order.
//
// The caller's membership and role were checked against the database at the
// start of this request (src/tenant.ts), right before this runs.
//
// Since step 16 the person confirms the order first. `ask` gets the order as it
// would be saved, inside the transaction that saves it; without a yes, the
// transaction is rolled back, the draft is unlocked, and its answer is returned.
export async function submitDraft(deps: {
  tenant: TenantContext;
  database: TenantDatabase;
  userState: UserStateApi;
  eventQueue: EventQueue;
  ask(order: CreateOrderOutput, draft: { customerEmail: string; orderRef: string | null }): ReturnType<Confirm>;
}): Promise<SubmitOutcome> {
  const { tenant, database, userState } = deps;
  const begun = await userState.beginSubmit();
  if (!begun.ok) {
    return {
      ok: false,
      message:
        begun.reason === "empty"
          ? "There is no draft order to submit, or it has no products yet. Add products with add_to_draft first."
          : "The draft has no customer yet. Ask the user for the customer's email, set it with add_to_draft, then call submit_draft again.",
    };
  }

  const { draft, submitRef } = begun;
  const order: NewOrder = {
    orderRef: submitRef,
    saleDate: draft.saleDate ?? todayUtc(),
    customerEmail: draft.customerEmail ?? "",
    lines: draft.lines,
  };

  let saved: CreateOrderOutput;
  let alreadySaved = false;
  try {
    saved = await database.forTenant(
      tenant,
      async (query) => {
        const created = await createOrderWithEvents(query, tenantEnvelope(tenant), order);
        const answer = await deps.ask(created, { customerEmail: order.customerEmail, orderRef: draft.orderRef });
        if (answer) throw new NotConfirmed(answer);
        return created;
      },
      { write: true },
    );
  } catch (error) {
    if (error instanceof NotConfirmed) {
      // Nothing was saved, so the user may still change the draft instead.
      await userState.abortSubmit(submitRef);
      return { ok: false, answer: error.answer };
    }
    if (error instanceof DuplicateOrderRefError) {
      const existing = await database.forTenant(tenant, (query) => readOrder(query, tenant.orgId, submitRef));
      if (!existing || !sameOrder(existing.customerEmail, existing.order, order)) {
        await userState.abortSubmit(submitRef);
        return {
          ok: false,
          message: `This company already has a different order numbered ${submitRef}, so nothing was saved. Give the draft another order_ref with add_to_draft (or ask the user for one), then call submit_draft again.`,
        };
      }
      saved = existing.order;
      alreadySaved = true;
    } else if (error instanceof OrderInputError) {
      // Nothing was saved, and the same draft would fail again: unlock it.
      await userState.abortSubmit(submitRef);
      return { ok: false, message: `${error.message} The draft is kept: fix it with add_to_draft, then call submit_draft again.` };
    } else {
      // Unknown: the order may or may not be saved. The draft stays locked to
      // the same number, so the retry the model is told to make is safe.
      throw error;
    }
  }

  // The order's events are in the outbox, saved with it (step 15). Also after
  // "already saved": the earlier call may have stopped before this line.
  await announceEvents(deps.eventQueue, tenant);
  await userState.finishSubmit(submitRef);
  return { ok: true, order: saved, alreadySaved };
}

// The saved order is this draft: same customer and the same products in the
// same quantities. The date may differ (a retry on another day).
function sameOrder(customerEmail: string, saved: CreateOrderOutput, draft: NewOrder): boolean {
  if (customerEmail !== draft.customerEmail || saved.lines.length !== draft.lines.length) return false;
  const key = (lines: { product: string; quantity: number }[]) =>
    lines
      .map((l) => `${l.product}\u0000${l.quantity}`)
      .sort()
      .join("\u0001");
  return key(saved.lines) === key(draft.lines);
}
