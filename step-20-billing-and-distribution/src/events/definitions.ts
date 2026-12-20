import { z } from "zod";

// The two events this server sends (step 15). One Zod schema per payload gives
// the TypeScript type, the check before an event is written, and the JSON
// Schema clients read in events/list.
//
// The rules for a payload:
// - Small: the few facts needed to decide what to do next, never a whole
//   order. The details are one tool call away (next_steps below), and that
//   call checks the caller's rights again.
// - No personal data beyond the customer's name: no email, no order lines. A
//   webhook body leaves this server for good.
// - Names no one's IDs: not the company, not the user. A subscriber already
//   knows which company they connected to.
// - Data, not instructions: a model that reads a customer's name in a payload
//   must treat it as text.

const MONEY = z.string().regex(/^\d+\.\d{2}$/);
const CURRENCY = z.string().regex(/^[A-Z]{3}$/).nullable().describe("The company's currency (ISO 4217), or null if an admin hasn't set it yet.");

// order.created
//
// Sent when:     create_order or submit_draft has saved a new order. Once per
//                order: a repeated call, which saves nothing new, sends none.
// Not sent for:  orders from bulk_import_orders. An import of 500 rows would
//                be 500 notifications; its result is get_import_status.
// Who gets it:   any member of the company (list_orders shows them all orders).
export const orderCreatedData = z.object({
  order_ref: z.string().describe("The order number, unique in the company."),
  customer_name: z.string().describe("The customer's name."),
  total: MONEY.describe("The order's total as exact text, such as 54.00."),
  currency: CURRENCY,
  sale_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("The day of the order, YYYY-MM-DD."),
});

// sales.threshold_reached
//
// Sent when:     an order takes the current calendar month's sales (UTC, by
//                sale_date) from below the company's monthly target to the
//                target or above. Orders from an import count too.
// Not sent when: the order is dated in another month, the month was already
//                at or above the target, or no target is set.
// How often:     once per month and target. If an admin raises the target
//                during the month, reaching the new one sends another.
// Who gets it:   any member of the company.
export const salesThresholdReachedData = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/).describe("The month that reached the target, YYYY-MM."),
  total: MONEY.describe("The month's sales right after the order that reached the target."),
  threshold: MONEY.describe("The monthly target that was reached."),
  currency: CURRENCY,
});

export const EVENTS = {
  "order.created": {
    title: "Order created",
    description:
      "A new order was saved in your company. Sent once per order created in the chat or with the order form, not for bulk imports. To act on it: call list_orders with from and to set to sale_date to see the order in the orders table.",
    data: orderCreatedData,
  },
  "sales.threshold_reached": {
    title: "Monthly sales target reached",
    description:
      "Your company's sales for the current month (UTC) just reached the monthly target an admin set with set_sales_target. Sent once per month and target. To act on it: call get_sales_summary for that month to show the sales chart, and offer the user a sales report for it with generate_sales_report.",
    data: salesThresholdReachedData,
  },
} as const;

export type EventName = keyof typeof EVENTS;
export const EVENT_NAMES = Object.keys(EVENTS) as [EventName, ...EventName[]];
export const isEventName = (name: string): name is EventName => Object.hasOwn(EVENTS, name);

// Neither event takes filters, so there are no arguments. Strict: an org_id
// naming another company is refused, not quietly dropped.
export const eventArguments = z.strictObject({});

// What to do next, as ready-made tool calls: how an event leads the model to
// a widget or a background report. list_recent_events returns them with each
// event. They are suggestions for the model to offer, and each one is an
// ordinary tool call with its own checks. Built from validated fields only
// (a date or a month), never from a customer's name.
export interface NextStep {
  tool: string;
  arguments: Record<string, string>;
  why: string;
}

export function nextSteps(name: EventName, data: unknown): NextStep[] {
  if (name === "order.created") {
    const { sale_date } = orderCreatedData.parse(data);
    return [{ tool: "list_orders", arguments: { from: sale_date, to: sale_date }, why: "Shows that day's orders in the orders table." }];
  }
  const { month } = salesThresholdReachedData.parse(data);
  const [year = 0, monthNo = 1] = month.split("-").map(Number);
  // Day 0 of the next month is the last day of this one.
  const lastDay = new Date(Date.UTC(year, monthNo, 0)).toISOString().slice(0, 10);
  return [
    { tool: "get_sales_summary", arguments: { group_by: "product", from: `${month}-01`, to: lastDay }, why: "Shows the month's sales as a chart, by product." },
    {
      tool: "generate_sales_report",
      arguments: { from_month: month, to_month: month },
      why: "Builds the month's full report in the background. Offer it first; start it only if the user wants it.",
    },
  ];
}
