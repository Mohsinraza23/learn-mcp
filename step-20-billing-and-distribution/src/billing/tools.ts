import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { recoverable, toolError, TRY_AGAIN } from "../errors";
import { rateLimited, RATE_LIMIT_NOTE } from "../rate-limit";
import { scopeFor } from "../scopes";
import { supportsUrls } from "../tasks/protocol";
import { isAdmin } from "../tenant";
import type { ToolDeps } from "../tools";
import { WIDGETS } from "../widgets/resources";
import { startCheckout } from "./checkout";
import { describePlan, METER_LABELS, METERS, type MyPlanOutput, myPlanOutput, periodOf, PLAN_IDS, PLANS, planSchema, resetsAt } from "./plans";
import { StripeNotReadyError } from "./stripe";

// get_my_plan and upgrade_plan (step 20). Neither can change the plan: one
// reads it, the other gives the person a link to Stripe's own payment page.
// Only Stripe's webhook changes it (src/billing/webhook.ts).
//
// In a ChatGPT listing (LISTING = "chatgpt") neither is offered, because a
// listed app may not show plans or lead to a payment. The limits stay.

const onlyThese = (tool: string, takes: string) => ({
  error: (issue: { code: string; keys?: string[] }) =>
    issue.code === "unrecognized_keys" ? `Unknown argument(s): ${(issue.keys ?? []).join(", ")}. ${tool} takes ${takes}, and always acts on the company you connected to.` : undefined,
});

const upgradeInput = z.strictObject(
  { plan: z.enum(["pro", "team"], { error: "plan must be pro or team." }).describe("The plan the user asked for: pro or team.") },
  onlyThese("upgrade_plan", "only plan"),
);
type UpgradeInput = z.infer<typeof upgradeInput>;

const upgradeOutput = z.object({
  status: z
    .enum(["link_ready", "page_opened", "already_paying", "payment_arriving"])
    .describe(
      "link_ready: give the user payment_url. page_opened: they went to the payment page; nothing is known about the payment yet. already_paying: change or cancel at plans_url. payment_arriving: just paid, not confirmed yet.",
    ),
  wanted_plan: planSchema,
  current_plan: planSchema.describe("The plan now. It changes only when Stripe confirms a payment."),
  payment_url: z.string().nullable().describe("Stripe's payment page, for the user to open in a browser, or null."),
  plans_url: z.string(),
});

export function registerBillingTools(server: McpServer, { tenant, call, database, userState, payments, openLink }: ToolDeps): void {
  if (!payments) return;
  const { plansUrl, stripe } = payments;

  registerAppTool(
    server,
    "get_my_plan",
    {
      ...{ scopeChallenge: scopeFor("get_my_plan") },
      title: "Get my plan",
      description:
        "Shows the plan of the company this connection works in and how much of each monthly limit it has used: tool calls, report months and imported rows. Use it when the user asks about their plan, usage or limits, or after an upgrade to see whether the payment has been confirmed. Any member may use it, and it isn't counted as a tool call.",
      inputSchema: z.strictObject({}, onlyThese("get_my_plan", "no arguments")),
      outputSchema: myPlanOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.plan.uri } },
    },
    recoverable(call, "get_my_plan", TRY_AGAIN, async () => {
      const [current, used] = await Promise.all([call.billing.plan(), call.billing.usage()]);
      const now = new Date();
      const { name, usdPerMonth, limits } = PLANS[current.plan];
      const plan: MyPlanOutput = {
        plan: current.plan,
        plan_name: name,
        usd_per_month: usdPerMonth,
        period: periodOf(now),
        resets_at: resetsAt(now),
        usage: METERS.map((meter) => ({
          meter,
          label: METER_LABELS[meter],
          used: used[meter],
          limit: limits[meter],
          left: Math.max(0, limits[meter] - used[meter]),
          percent: Math.min(100, Math.round((used[meter] / limits[meter]) * 100)),
        })),
        ends_at: current.endsAt,
        can_change_plan: isAdmin(tenant),
        plans_url: plansUrl,
      };
      const lines = [
        `This company is on the ${name} plan ($${usdPerMonth} a month).`,
        ...plan.usage.map((u) => `- ${u.label}: ${u.used} of ${u.limit} used (${u.left} left)`),
        `The counts start again at ${plan.resets_at}.`,
      ];
      if (current.endsAt) lines.push(`The plan was cancelled and ends at ${current.endsAt}; after that the company is on the Free plan.`);
      if (current.status === "past_due") lines.push("The last payment failed. Stripe will try the card again; an owner or admin can update it on the plans page.");
      lines.push(isAdmin(tenant) ? `To change the plan, open ${plansUrl} in a browser.` : `Only an owner or admin can change the plan, at ${plansUrl}`);
      return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: plan };
    }),
  );

  server.registerTool(
    "upgrade_plan",
    {
      scopeChallenge: scopeFor("upgrade_plan"),
      title: "Upgrade the plan",
      description: `Opens Stripe's payment page in the user's browser, to put the company this connection works in on a paid plan. Plans: ${PLAN_IDS.map(describePlan).join("; ")}. Call it only when the user asks to upgrade, with the plan they named. The payment happens on Stripe's page: never ask for card details in the chat. The plan changes only when Stripe confirms the payment, so afterwards check get_my_plan and never tell the user it worked before that. Only owners and admins may use it: for a member it returns a Forbidden (403) error, and calling again won't help. ${RATE_LIMIT_NOTE}`,
      inputSchema: upgradeInput,
      outputSchema: upgradeOutput,
      // It creates a payment page at Stripe, so it reaches outside this server.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    recoverable(call, "upgrade_plan", TRY_AGAIN, rateLimited({ userState, call }, async (args: UpgradeInput, ctx) => {
      // Before anything else, on the first call and on the retry alike.
      if (!isAdmin(tenant)) {
        return toolError(
          "Forbidden (403): only an owner or admin of this company can change its plan, and you are a member. Nothing was changed. Calling again won't help: tell the user to ask one of their company's admins.",
        );
      }
      const { plan: current } = await call.billing.plan();
      const result = (status: z.infer<typeof upgradeOutput>["status"], text: string, payment_url: string | null = null) => ({
        content: [{ type: "text" as const, text }],
        structuredContent: { status, wanted_plan: args.plan, current_plan: current, payment_url, plans_url: plansUrl },
      });

      // The retry after the user answered: no second payment page is made.
      const answer = await openLink.answer(ctx, { tool: "upgrade_plan", args });
      if (answer === "invalid") {
        return toolError("This answer can't be trusted: it doesn't match the question this server asked, or it is too old. Nothing was changed. If the user still wants to upgrade, call upgrade_plan again.");
      }
      if (answer === "declined") return toolError("The user chose not to open the payment page. Nothing was changed. Don't call this again unless they ask for it.");
      if (answer === "opened") {
        return result(
          "page_opened",
          `The user agreed to open the payment page in their browser. The company is on the ${PLANS[current].name} plan until Stripe confirms the payment, usually within a minute of it. Ask the user to say when they have paid, then call get_my_plan.`,
        );
      }

      let started;
      try {
        started = await startCheckout({ tenant, database, stripe, plansUrl }, args.plan);
      } catch (error) {
        if (error instanceof StripeNotReadyError) return toolError("Payments aren't set up on this server yet, so nothing was changed. Calling again won't help: tell the user to contact Stockroom.");
        throw error;
      }
      if (started.kind === "already_paying") {
        return result("already_paying", `This company already pays for a plan (now ${PLANS[current].name}), so no new payment was started. To change or cancel it, the user opens ${plansUrl} in their browser and signs in.`);
      }
      if (started.kind === "payment_arriving") {
        return result("payment_arriving", "A payment was just made for this company, and Stripe hasn't confirmed it yet, so no new one was started. Call get_my_plan in a minute.");
      }
      const { name, usdPerMonth } = PLANS[args.plan];
      if (supportsUrls(ctx)) {
        return openLink.ask(ctx, {
          tool: "upgrade_plan",
          args,
          url: started.url,
          message: `Open Stripe's payment page to put your company on the ${name} plan, $${usdPerMonth} a month (test mode: no real money)? The plan changes when Stripe confirms the payment.`,
        });
      }
      // A client that can't open a link itself.
      return result(
        "link_ready",
        `Nothing has changed yet. Give the user this link to open in their browser and pay on Stripe's page (${name}, $${usdPerMonth} a month, test mode; the link works for 30 minutes):\n${started.url}\nWhen they say they have paid, call get_my_plan to see whether Stripe has confirmed it.`,
        started.url,
      );
    })),
  );
}
