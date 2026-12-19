import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { recoverable, toolError, TRY_AGAIN } from "../errors";
import { scopeFor } from "../scopes";
import { RATE_LIMIT_NOTE, rateLimited } from "../rate-limit";
import { CONFIRM_NOTE, confirmationToken, oneLine } from "../confirm";
import { createOrderInput, createOrderOutput, ONE_LINE } from "../sales/schema";
import { confirmOrder } from "../sales/tools";
import type { ToolDeps } from "../tools";
import { type Draft, DRAFT_TTL_MS, MAX_DRAFT_LINES } from "../user-state";
import { submitDraft } from "./submit";

// The draft order tools (step 11). The draft lives in the signed-in user's own
// UserState Durable Object (deps.userState, named from the verified company
// and user), so it survives between messages and clients, and no one else
// can see it. Nothing reaches Neon until submit_draft.

// Strict inputs, as everywhere: an argument a tool doesn't have, such as an
// org_id or user_id, is refused rather than dropped.
function strict<S extends z.ZodRawShape>(tool: string, shape: S, takes: string) {
  return z.strictObject(shape, {
    error: (issue: { code: string; keys?: string[] }) =>
      issue.code === "unrecognized_keys"
        ? `Unknown argument(s): ${(issue.keys ?? []).join(", ")}. ${tool} takes ${takes}, and always works on the signed-in user's own draft.`
        : undefined,
  });
}

const QUANTITY = "quantity must be a whole number from 0 to 10000 (0 removes the product from the draft).";
const PRODUCT = "product must be the exact name of a product in the company's catalog.";

const addInput = strict(
  "add_to_draft",
  {
    order_ref: createOrderInput.shape.order_ref
      .optional()
      .describe("The order number for the receipt, unique within the company, such as HS-2001. Leave out to have submit_draft make one."),
    customer_email: createOrderInput.shape.customer_email
      .optional()
      .describe("The email of an existing customer of the company, who the order is for."),
    sale_date: createOrderInput.shape.sale_date.describe(
      "The day of the order, written as YYYY-MM-DD. Leave out for the day it is submitted. Never in the future.",
    ),
    lines: z
      .array(
        z.strictObject({
          product: z.string({ error: PRODUCT }).trim().min(1, PRODUCT).max(100, "product must be at most 100 characters.").regex(ONE_LINE, PRODUCT).describe("The product's exact catalog name."),
          quantity: z.number({ error: QUANTITY }).int(QUANTITY).min(0, QUANTITY).max(10_000, QUANTITY).describe("The quantity to set for this product; 0 removes it."),
        }),
        { error: `lines must list 1 to ${MAX_DRAFT_LINES} products, each with a quantity.` },
      )
      .min(1, "lines, if given, must list at least one product.")
      .max(MAX_DRAFT_LINES, `lines may list at most ${MAX_DRAFT_LINES} products.`)
      .refine((lines) => new Set(lines.map((l) => l.product)).size === lines.length, {
        message: "Each product may appear only once in lines.",
      })
      .optional()
      .describe("Products to put on the draft. Each sets that product's quantity (replacing any earlier one); quantity 0 removes it."),
  },
  "order_ref, customer_email, sale_date and lines",
).refine((input) => Object.values(input).some((value) => value !== undefined), {
  message: "Nothing to change: give at least one of order_ref, customer_email, sale_date or lines.",
});
type AddInput = z.infer<typeof addInput>;

const draftSchema = z.object({
  order_ref: z.string().nullable().describe("The order number, or null if submit_draft will make one."),
  customer_email: z.string().nullable().describe("The customer's email, or null if not set yet."),
  sale_date: z.string().nullable().describe("The order's day (YYYY-MM-DD), or null for the day it is submitted."),
  lines: z.array(z.object({ product: z.string(), quantity: z.number().int() })).describe("The products and quantities, in the order added."),
  updated_at: z.string().describe("When the draft last changed (ISO 8601)."),
  expires_at: z.string().describe("When the draft is cleared if nothing changes it before then (ISO 8601)."),
  submitting: z.boolean().describe("True if a submit is under way or failed part-way: call submit_draft to finish it."),
});
const draftOutput = z.object({ draft: draftSchema.nullable().describe("The user's draft order, or null if they have none.") });

function toOutput(draft: Draft): z.infer<typeof draftSchema> {
  return {
    order_ref: draft.orderRef,
    customer_email: draft.customerEmail,
    sale_date: draft.saleDate,
    lines: draft.lines,
    updated_at: new Date(draft.updatedAt).toISOString(),
    expires_at: new Date(draft.updatedAt + DRAFT_TTL_MS).toISOString(),
    submitting: draft.submitRef !== null,
  };
}

function describeDraft(draft: Draft): string {
  const lines = draft.lines.length > 0 ? draft.lines.map((l) => `- ${l.product}: ${l.quantity}`).join("\n") : "(no products yet)";
  const missing = [
    draft.customerEmail ? null : "a customer email",
    draft.lines.length > 0 ? null : "at least one product",
  ].filter((m): m is string => m !== null);
  return [
    `Draft order ${draft.orderRef ?? "(number made on submit)"} for ${draft.customerEmail ?? "(no customer yet)"}, dated ${draft.saleDate ?? "the day it is submitted"}:`,
    lines,
    missing.length > 0 ? `Still needed before submit_draft: ${missing.join(" and ")}.` : "Ready: call submit_draft, which asks the user to confirm it.",
    `It is kept until ${new Date(draft.updatedAt + DRAFT_TTL_MS).toISOString()} unless changed or submitted.`,
  ].join("\n");
}

export function registerDraftTools(server: McpServer, { tenant, call, confirm, database, userState, events }: ToolDeps): void {
  server.registerTool(
    "add_to_draft",
    {
      scopeChallenge: scopeFor("add_to_draft"),
      title: "Add to draft order",
      description: `Builds the signed-in user's draft order over several messages, without saving an order yet. Sets any of: the order number (order_ref), the customer (by the email of an existing customer), the day (sale_date), and products (lines). Each line sets that product's quantity, replacing an earlier one; quantity 0 removes it. Up to ${MAX_DRAFT_LINES} products. Products and the customer are checked when the draft is submitted. Use view_draft to show it, submit_draft to turn it into an order, clear_draft to throw it away. A draft untouched for 24 hours is cleared. ${RATE_LIMIT_NOTE}`,
      inputSchema: addInput,
      outputSchema: draftOutput,
      // Changes only the user's own draft, never an order (not destructive);
      // the same call twice leaves the same draft (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    recoverable(
      call,
      "add_to_draft",
      TRY_AGAIN,
      rateLimited({ userState, call }, async (args: AddInput) => {
        const result = await userState.updateDraft({
          ...(args.order_ref !== undefined ? { orderRef: args.order_ref } : {}),
          ...(args.customer_email !== undefined ? { customerEmail: args.customer_email } : {}),
          ...(args.sale_date !== undefined ? { saleDate: args.sale_date } : {}),
          ...(args.lines !== undefined ? { lines: args.lines } : {}),
        });
        if (!result.ok) {
          return toolError(
            result.reason === "submitting"
              ? "The draft is being submitted (or a submit failed part-way), so it can't be changed now. Call submit_draft to finish it; if the user wants to start again instead, call clear_draft."
              : `A draft can hold at most ${MAX_DRAFT_LINES} products, so nothing was changed. Remove some (quantity 0) or submit this one first.`,
          );
        }
        return {
          content: [{ type: "text" as const, text: `Draft updated.\n${describeDraft(result.draft)}` }],
          structuredContent: { draft: toOutput(result.draft) },
        };
      }),
    ),
  );

  server.registerTool(
    "view_draft",
    {
      scopeChallenge: scopeFor("view_draft"),
      title: "View draft order",
      description:
        "Shows the signed-in user's draft order: its order number, customer, day and products, what is still missing before it can be submitted, and when it will be cleared if left untouched. Says so if there is no draft.",
      inputSchema: strict("view_draft", {}, "no arguments"),
      outputSchema: draftOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    recoverable(call, "view_draft", TRY_AGAIN, async () => {
      const draft = await userState.viewDraft();
      if (!draft) {
        return {
          content: [{ type: "text" as const, text: "There is no draft order. Start one with add_to_draft." }],
          structuredContent: { draft: null },
        };
      }
      return { content: [{ type: "text" as const, text: describeDraft(draft) }], structuredContent: { draft: toOutput(draft) } };
    }),
  );

  server.registerTool(
    "clear_draft",
    {
      scopeChallenge: scopeFor("clear_draft"),
      title: "Clear draft order",
      description: `Throws away the signed-in user's draft order. Orders already submitted are not affected. The draft can't be brought back. ${CONFIRM_NOTE} ${RATE_LIMIT_NOTE}`,
      inputSchema: strict("clear_draft", { confirmation_token: confirmationToken }, "only confirmation_token"),
      outputSchema: z.object({ cleared: z.boolean().describe("True if there was a draft to clear.") }),
      // Removes the draft (destructive); clearing twice is the same as once.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    recoverable(
      call,
      "clear_draft",
      TRY_AGAIN,
      rateLimited({ userState, call }, async (args: { confirmation_token?: string }, ctx) => {
        // No draft, or an empty one: nothing to lose, so nothing to ask.
        const draft = await userState.viewDraft();
        if (draft && (draft.lines.length > 0 || draft.customerEmail || draft.orderRef)) {
          const stop = await confirm(ctx, {
            tool: "clear_draft",
            args,
            summary: `Throw away your draft order ${draft.orderRef ?? "(no number yet)"} for ${draft.customerEmail ?? "(no customer yet)"}, with ${draft.lines.length} product(s), last changed ${new Date(draft.updatedAt).toISOString()}. It can't be brought back.`,
            word: draft.orderRef ?? "CLEAR",
          });
          if (stop) return stop;
        }
        const cleared = await userState.clearDraft();
        return {
          content: [{ type: "text" as const, text: cleared ? "The draft order was cleared." : "There was no draft order to clear." }],
          structuredContent: { cleared },
        };
      }),
    ),
  );

  server.registerTool(
    "submit_draft",
    {
      scopeChallenge: scopeFor("submit_draft"),
      title: "Submit draft order",
      description: `Turns the signed-in user's draft order into a real order for their company, with the same checks as create_order (an existing customer, exact catalog product names, current list prices), then clears the draft. An order can't be changed or deleted afterwards. ${CONFIRM_NOTE} If it fails, the error says what to fix, and the draft is kept. Calling it again after a failure or a lost reply never creates a second order: it finishes the same one. ${RATE_LIMIT_NOTE}`,
      inputSchema: strict("submit_draft", { confirmation_token: confirmationToken }, "only confirmation_token"),
      outputSchema: createOrderOutput.extend({
        already_saved: z.boolean().describe("True if an earlier submit_draft call had already saved this order; it was not saved again."),
      }),
      // Adds an order (not read-only) but changes nothing that exists (not
      // destructive). A repeat finishes the same order (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    recoverable(
      call,
      "submit_draft",
      TRY_AGAIN,
      rateLimited({ userState, call }, async (args: { confirmation_token?: string }, ctx) => {
        const outcome = await submitDraft({
          tenant,
          database,
          userState,
          eventQueue: events.queue,
          ask: (order, draft) =>
            confirmOrder(confirm, ctx, { tool: "submit_draft", args, word: draft.orderRef ?? "SUBMIT" }, order, draft.customerEmail, draft.orderRef !== null),
        });
        if (!outcome.ok) return "answer" in outcome ? outcome.answer : toolError(outcome.message);
        const { order, alreadySaved } = outcome;
        const list = order.lines.map((l) => `- ${l.line_no}. ${oneLine(l.product)}: ${l.quantity} × ${l.unit_price} = ${l.line_total}`);
        const text = `${alreadySaved ? "This draft had already been saved by an earlier call, so no second order was made: order" : "Created order"} ${order.order_ref} on ${order.sale_date} for ${oneLine(order.customer)}, ${order.lines.length} line(s), total ${order.total}:\n${list.join("\n")}\nThe draft was cleared.`;
        return { content: [{ type: "text" as const, text }], structuredContent: { ...order, already_saved: alreadySaved } };
      }),
    ),
  );
}
