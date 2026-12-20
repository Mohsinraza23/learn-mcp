import { page } from "../auth/pages";
import { currentRole, routedTenant } from "../authority";
import { describeError } from "../db";
import type { TenantDatabase } from "../tenant-router";
import { startCheckout } from "./checkout";
import { describePlan, PLAN_IDS, PLANS, planSchema } from "./plans";
import { type StripeApi, StripeNotReadyError } from "./stripe";

// /plans: where an owner or admin sees the plans and goes to Stripe to pay,
// change or cancel. The limit messages and get_my_plan link here, because a
// payment must happen outside the chat, and because this page signs the person
// in, so a link passed around gives nobody a way to act for the company.

export const PLANS_PATH = "/plans";
const OPEN_PATH = "/plans/open";

export interface PlansDeps {
  origin: string;
  authDb: D1Database;
  database: TenantDatabase;
  stripe: StripeApi;
  // The signed-in person and the company chosen on this page, from Better
  // Auth's session, or null.
  session(headers: Headers): Promise<{ userId: string; orgId: string | null } | null>;
  allowed(who: { orgId: string; userId: string }): Promise<boolean>;
}

export async function plansRoute(request: Request, deps: PlansDeps): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname === PLANS_PATH && request.method === "GET") return page("Plans", BODY, SCRIPT);
  if (pathname === OPEN_PATH && request.method === "POST") return open(request, deps);
  return null;
}

const say = (status: number, message: string) => Response.json({ message }, { status, headers: { "cache-control": "no-store" } });

async function open(request: Request, deps: PlansDeps): Promise<Response> {
  // The browser sends the session cookie along with any request, so only a
  // request from our own page counts.
  if (request.headers.get("origin") !== deps.origin || !request.headers.get("content-type")?.startsWith("application/json")) return say(403, "Open this from the Stockroom plans page.");
  const session = await deps.session(request.headers);
  if (!session) return say(401, "Sign in first.");
  if (!session.orgId) return say(400, "Choose a company first.");
  const who = { orgId: session.orgId, userId: session.userId };
  if (!(await deps.allowed(who))) return say(429, "Too many requests. Try again in a minute.");
  const wanted = (await request.json().catch(() => null)) as { plan?: unknown } | null;
  const plan = planSchema.exclude(["free"]).safeParse(wanted?.plan);
  if (!plan.success) return say(400, "Choose Pro or Team.");

  // The session says which company was picked; the membership table says
  // whether this person may act for it, now.
  const role = await currentRole(deps.authDb, who);
  if (role !== "owner" && role !== "admin") return say(403, "Only an owner or admin of this company can change its plan. Ask one of them.");
  try {
    const tenant = { ...(await routedTenant(deps.authDb, who.orgId)), userId: who.userId };
    const plansUrl = `${deps.origin}${PLANS_PATH}`;
    const started = await startCheckout({ tenant, database: deps.database, stripe: deps.stripe, plansUrl }, plan.data);
    if (started.kind === "payment_arriving") return say(409, "A payment was just made for this company. Its plan changes as soon as Stripe confirms it, usually within a minute.");
    const url = started.kind === "checkout" ? started.url : await deps.stripe.createPortal({ customerId: started.customerId, returnTo: plansUrl });
    return Response.json({ url }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.error({ event: "plans_page_failed", orgId: who.orgId, userId: who.userId, error: describeError(error) });
    return error instanceof StripeNotReadyError ? say(503, "Payments aren't set up on this server yet.") : say(502, "The payment page could not be opened. Nothing was charged. Try again in a minute.");
  }
}

const BODY = `
<h1>Stockroom plans</h1>
<p id="back" role="status" hidden></p>
<ul>${PLAN_IDS.map((id) => `<li>${describePlan(id)}</li>`).join("")}</ul>
<p>Test mode: no real money is taken. Paying, changing and cancelling happen on Stripe's own pages.</p>
<form id="sign-in-form" hidden>
  <p>Sign in to choose a plan for your company.</p>
  <label>Email <input id="email" type="email" autocomplete="email" required></label>
  <label>Password <input id="password" type="password" autocomplete="current-password" minlength="8" required></label>
  <button type="submit">Sign in</button>
</form>
<div id="choose" hidden>
  <p>Signed in as <strong id="me"></strong>.</p>
  <label>Company <select id="company"></select></label>
  <div class="row">${(["pro", "team"] as const).map((id) => `<button type="button" data-plan="${id}">Choose ${PLANS[id].name}</button>`).join("")}</div>
  <p>Already paying? Either button opens your billing page, where you can change or cancel the plan.</p>
</div>
`;

// Names go in with textContent, so a company name can't add markup.
const SCRIPT = `
const back = document.getElementById("back");
const paid = params.get("paid");
if (paid) {
  back.textContent = paid === "1"
    ? "Thank you. The plan changes as soon as Stripe confirms the payment, usually within a minute. You can close this page and ask for your plan in the chat."
    : "Nothing was paid and nothing changed.";
  back.hidden = false;
}
const company = document.getElementById("company");
async function show() {
  const session = await api("/get-session");
  document.getElementById("sign-in-form").hidden = Boolean(session);
  document.getElementById("choose").hidden = !session;
  if (!session) return;
  document.getElementById("me").textContent = session.user.email;
  company.replaceChildren();
  for (const c of await api("/organization/list")) {
    const option = document.createElement("option");
    option.value = c.id;
    option.textContent = c.name;
    option.selected = c.id === session.session.activeOrganizationId;
    company.append(option);
  }
}
show().catch((error) => showError(error.message));
document.getElementById("sign-in-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  try {
    await api("/sign-in/email", { email: document.getElementById("email").value, password: document.getElementById("password").value });
    await show();
  } catch (error) { showError(error.message); }
});
const buttons = [...document.querySelectorAll("[data-plan]")];
for (const button of buttons) button.addEventListener("click", async () => {
  errorBox.hidden = true;
  for (const b of buttons) b.disabled = true;
  try {
    // Better Auth checks that this person belongs to the company.
    await api("/organization/set-active", { organizationId: company.value });
    const response = await fetch("${OPEN_PATH}", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan: button.dataset.plan }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message);
    location.assign(data.url);
  } catch (error) {
    showError(error.message);
    for (const b of buttons) b.disabled = false;
  }
});
`;
