import { env } from "cloudflare:workers";
import { createRequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { assertConfirmationKey, bindingOf } from "../src/confirm";
import { tenantObjectName } from "../src/tenant";
import { askMcp, connectNewUser, connectToCompany } from "./helpers";
import { ownerRows, ownerWrite } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// SECURITY.md R2: nothing that can't be undone happens without the person's
// own, unforged, unused, unexpired yes for exactly that thing. Everything goes
// through the whole Worker with real tokens. Each company is a copy of Harbor
// Street Supplies.

type User = Awaited<ReturnType<typeof connectNewUser>>;
interface Result {
  resultType?: string;
  isError?: boolean;
  content: { text: string }[];
  structuredContent?: { confirmation?: { summary: string; confirmation_token: string } } & Record<string, unknown>;
  requestState?: string;
  inputRequests?: { confirm?: { method: string; params: { mode?: string; message: string; requestedSchema: { properties: Record<string, unknown>; required: string[] } } } };
}
const FORMS = { elicitation: { form: {} } };
const CUSTOMER = "aisha.khan@example.com";

const orgs: string[] = [];
async function newUser(): Promise<User> {
  const user = await connectNewUser();
  await copyCompanyData("demo-harbor-supply", user.orgId);
  orgs.push(user.orgId);
  return user;
}
afterAll(async () => {
  for (const org of orgs) await deleteCompanyData(org);
}, 120_000);

let a: User;
let b: User;
beforeAll(async () => {
  a = await newUser();
  b = await newUser();
}, 120_000);

// The write limit (20 calls in a burst) is tested elsewhere; here every test
// starts with a full allowance.
beforeEach(async () => {
  for (const user of [a, b]) {
    await runInDurableObject(env.USER_STATE.getByName(tenantObjectName(user)), (_object, state) => void state.storage.sql.exec("DELETE FROM rate_hits"));
  }
});

// One request and nothing more: no automatic yes.
async function call(token: string, name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}): Promise<Result> {
  const response = await askMcp(token, "tools/call", { name, arguments: args, ...extra }, false, {}, capabilities);
  expect(response.status, name).toBe(200);
  const body = (await response.json()) as { result?: Result; error?: unknown };
  expect(body.error, name).toBeUndefined();
  return body.result as Result;
}
const text = (result: Result) => result.content?.[0]?.text ?? "";
const order = (ref: string) => ({ order_ref: ref, customer_email: CUSTOMER, lines: [{ product: "Stapler", quantity: 2 }] });
const saved = async (orgId: string, ref: string) =>
  (await ownerRows<{ n: number }>("SELECT count(*)::int AS n FROM sales WHERE org_id = $1 AND order_ref = $2", [orgId, ref]))[0]?.n;

const ask = (user: User, ref: string) => call(user.accessToken, "create_order", order(ref), {}, FORMS);
const answer = (token: string, ref: string, state: string | undefined, typed: string, action = "accept") =>
  call(token, "create_order", order(ref), { ...(state === undefined ? {} : { requestState: state }), inputResponses: { confirm: { action, ...(action === "accept" ? { content: { typed } } : {}) } } }, FORMS);
// The last character of a signature can carry unused bits, so change the first of the last part.
function tampered(seal: string): string {
  const at = seal.lastIndexOf(".") + 1;
  return seal.slice(0, at) + (seal[at] === "A" ? "B" : "A") + seal.slice(at + 1);
}

describe("with a client that shows forms", () => {
  it("says exactly what will happen, saves nothing, and saves it once the order number is typed", async () => {
    const question = await ask(a, "CF-1");
    expect(question.resultType).toBe("input_required");
    const form = question.inputRequests?.confirm;
    expect(form).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
    for (const part of ["CF-1", "Aisha Khan", CUSTOMER, '"Stapler": 2 × 12.50 = 25.00', "total 25.00", 'type "CF-1"']) expect(form?.params.message).toContain(part);
    expect(await saved(a.orgId, "CF-1")).toBe(0);

    const done = await answer(a.accessToken, "CF-1", question.requestState, " cf-1 ");
    expect(done.isError, text(done)).toBeFalsy();
    expect(await saved(a.orgId, "CF-1")).toBe(1);
  });

  it("asks for one word and never for a password, token or payment detail", async () => {
    const question = await ask(a, "CF-2");
    const schema = question.inputRequests?.confirm?.params.requestedSchema;
    expect(Object.keys(schema?.properties ?? {})).toEqual(["typed"]);
    expect(JSON.stringify(question.inputRequests)).not.toMatch(/password|secret|token|card|payment/i);
  });

  it.each([
    ["the form was declined", "decline", ""],
    ["the form was closed", "cancel", ""],
    ["the wrong word was typed", "accept", "yes"],
    ["nothing was typed", "accept", ""],
  ])("refuses when %s", async (_why, action, typed) => {
    const ref = `CF-3-${crypto.randomUUID().slice(0, 8)}`;
    const question = await ask(a, ref);
    const refused = await answer(a.accessToken, ref, question.requestState, typed, action);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("Nothing was changed.");
    expect(await saved(a.orgId, ref)).toBe(0);
  });

  it("refuses an answer whose state is missing", async () => {
    const refused = await answer(a.accessToken, "CF-4", undefined, "CF-4");
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("without the sealed state");
    expect(await saved(a.orgId, "CF-4")).toBe(0);
  });

  it("refuses a state that was changed, or sealed with another key", async () => {
    const question = await ask(a, "CF-5");
    const forged = await createRequestStateCodec({ key: "another-key-another-key-another-key-00", ttlSeconds: 300 }).mint({ n: crypto.randomUUID(), via: "form" }, {} as ServerContext);
    for (const state of [tampered(question.requestState ?? ""), "nonsense", forged]) {
      const refused = await answer(a.accessToken, "CF-5", state, "CF-5");
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("altered");
    }
    expect(await saved(a.orgId, "CF-5")).toBe(0);
  });

  it("refuses a state from another user, and from another company", async () => {
    const question = await ask(a, "CF-6");
    const refused = await answer(b.accessToken, "CF-6", question.requestState, "CF-6");
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("another user or company");
    expect(await saved(a.orgId, "CF-6")).toBe(0);
    expect(await saved(b.orgId, "CF-6")).toBe(0);
  });

  it("refuses a state used for other arguments or another tool", async () => {
    const question = await ask(a, "CF-7");
    const more = { ...order("CF-7"), lines: [{ product: "Stapler", quantity: 2000 }] };
    const extra = { requestState: question.requestState, inputResponses: { confirm: { action: "accept", content: { typed: "CF-7" } } } };
    expect(text(await call(a.accessToken, "create_order", more, extra, FORMS))).toContain("other arguments");
    await call(a.accessToken, "add_to_draft", order("CF-7"));
    expect(text(await call(a.accessToken, "submit_draft", {}, extra, FORMS))).toContain("given for something else");
    expect(await saved(a.orgId, "CF-7")).toBe(0);
  });

  it("works once: the same answer again is refused", async () => {
    const email = `guest-${crypto.randomUUID()}@example.test`;
    const invite = (extra = {}) => call(a.accessToken, "invite_member", { email }, extra, FORMS);
    const question = await invite();
    const extra = { requestState: question.requestState, inputResponses: { confirm: { action: "accept", content: { typed: email } } } };
    expect((await invite(extra)).isError).toBeFalsy();
    await env.AUTH_DB.prepare(`UPDATE "invitation" SET "status" = 'canceled' WHERE "email" = ?1`).bind(email).run();
    const replay = await invite(extra);
    expect(replay.isError).toBe(true);
    expect(text(replay)).toContain("already been used");
  });
});

describe("with a client that shows no forms: two calls", () => {
  const first = (user: User, ref: string) => call(user.accessToken, "create_order", order(ref));
  const second = (token: string, ref: string, confirmation_token: string) => call(token, "create_order", { ...order(ref), confirmation_token });
  const tokenOf = (result: Result) => result.structuredContent?.confirmation?.confirmation_token ?? "";

  it("returns the summary and a token, saves nothing, and saves it on the second call", async () => {
    const question = await first(a, "CT-1");
    expect(question.isError).toBe(true);
    expect(text(question)).toContain("Nothing has been done yet");
    expect(question.structuredContent?.confirmation?.summary).toContain("total 25.00");
    expect(await saved(a.orgId, "CT-1")).toBe(0);
    const done = await second(a.accessToken, "CT-1", tokenOf(question));
    expect(done.isError, text(done)).toBeFalsy();
    expect(await saved(a.orgId, "CT-1")).toBe(1);
  });

  it("puts no ID or argument in the token in readable form", async () => {
    const token = tokenOf(await first(a, "CT-2"));
    const readable = token.split(".").map((part) => { try { return atob(part.replaceAll("-", "+").replaceAll("_", "/")); } catch { return ""; } }).join(" ");
    for (const secret of [a.orgId, a.userId, CUSTOMER, "CT-2"]) expect(`${token} ${readable}`).not.toContain(secret);
  });

  it("refuses a changed token, a replay from another company, and other arguments", async () => {
    const token = tokenOf(await first(a, "CT-3"));
    expect(text(await second(a.accessToken, "CT-3", tampered(token)))).toContain("altered");
    expect(text(await second(b.accessToken, "CT-3", token))).toContain("another user or company");
    expect(text(await second(a.accessToken, "CT-3B", token))).toContain("other arguments");
    for (const user of [a, b]) expect(await saved(user.orgId, "CT-3")).toBe(0);
  });

  it("refuses the same user in their other company, and a colleague in the same one", async () => {
    const person = await newUser();
    const created = await person.browser.call("/api/auth/organization/create", { method: "POST", json: { name: "Second", slug: `second-${crypto.randomUUID()}` } });
    const secondOrg = created.data.id as string;
    await copyCompanyData("demo-harbor-supply", secondOrg);
    orgs.push(secondOrg);
    const inSecond = await connectToCompany(person.browser, secondOrg);
    const token = tokenOf(await first(person, "CT-4"));
    expect(text(await second(inSecond, "CT-4", token))).toContain("another user or company");
    expect(await saved(secondOrg, "CT-4")).toBe(0);

    const colleague = await connectNewUser();
    await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(crypto.randomUUID(), person.orgId, colleague.userId, "admin", new Date().toISOString())
      .run();
    const colleagueToken = await connectToCompany(colleague.browser, person.orgId);
    expect(text(await second(colleagueToken, "CT-4", token))).toContain("another user or company");
    expect(await saved(person.orgId, "CT-4")).toBe(0);
  }, 90_000);

  // Sealed as the server seals it, with the server's key and bindingOf(), but
  // for one second. The fresh twin shows that only its age is wrong.
  it("refuses an expired token", async () => {
    const summary = (await first(a, "CT-5")).structuredContent?.confirmation?.summary ?? "";
    const bind = () => bindingOf(a, { tool: "create_order", args: order("CT-5"), summary, word: "CT-5" });
    const mint = (ttlSeconds: number) => createRequestStateCodec({ key: env.CONFIRMATION_KEY, ttlSeconds, bind }).mint({ n: crypto.randomUUID(), via: "token" }, {} as ServerContext);
    const short = await mint(1);
    const fresh = await mint(300);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(text(await second(a.accessToken, "CT-5", short))).toContain("has expired");
    expect(await saved(a.orgId, "CT-5")).toBe(0);
    expect((await second(a.accessToken, "CT-5", fresh)).isError).toBeFalsy();
  });

  it("refuses when what would happen changed after the question", async () => {
    const token = tokenOf(await first(a, "CT-6"));
    await ownerWrite("UPDATE products SET list_price = list_price + 1 WHERE org_id = $1 AND name = 'Stapler'", [a.orgId]);
    const refused = await second(a.accessToken, "CT-6", token);
    await ownerWrite("UPDATE products SET list_price = list_price - 1 WHERE org_id = $1 AND name = 'Stapler'", [a.orgId]);
    expect(text(refused)).toContain("what would happen has changed");
    expect(await saved(a.orgId, "CT-6")).toBe(0);
  });

  it("works once, even for two second calls at the same moment", async () => {
    const email = `guest-${crypto.randomUUID()}@example.test`;
    const question = await call(a.accessToken, "invite_member", { email });
    const go = () => call(a.accessToken, "invite_member", { email, confirmation_token: tokenOf(question) });
    const results = await Promise.all([go(), go()]);
    const texts = results.map(text);
    // The loser is refused, or finds the invitation already open: one invitation either way.
    expect(results.filter((r) => !r.isError).length, texts.join("\n")).toBeGreaterThan(0);
    const { results: rows } = await env.AUTH_DB.prepare('SELECT "id" FROM "invitation" WHERE "email" = ?1').bind(email).all();
    expect(rows).toHaveLength(1);
  });

  it("a form's state can't be passed off as a token", async () => {
    const question = await ask(a, "CT-7");
    expect(text(await second(a.accessToken, "CT-7", question.requestState ?? ""))).toContain("altered");
    expect(await saved(a.orgId, "CT-7")).toBe(0);
  });

  it("checks the role again on the second call", async () => {
    const owner = await connectNewUser();
    const email = `guest-${crypto.randomUUID()}@example.test`;
    const token = tokenOf(await call(owner.accessToken, "invite_member", { email }));
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1`).bind(owner.userId).run();
    expect(text(await call(owner.accessToken, "invite_member", { email, confirmation_token: token }))).toContain("Forbidden (403)");
  });
});

describe("every tool that can't be undone asks first", () => {
  it("changes nothing on the first call", async () => {
    const owner = await newUser();
    const guest = await connectNewUser();
    await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(crypto.randomUUID(), owner.orgId, guest.userId, "member", new Date().toISOString())
      .run();
    const go = (name: string, args: Record<string, unknown>) => call(owner.accessToken, name, args);
    const tokenIn = (r: Result) => r.structuredContent?.confirmation?.confirmation_token;
    const yes = async (name: string, args: Record<string, unknown>) => {
      const question = await go(name, args);
      const token = tokenIn(question);
      return token ? go(name, { ...args, confirmation_token: token }) : question;
    };

    await go("add_to_draft", order("AL-1"));
    const DOC = "# Returns\nOwner: Sales.\n\n1. Goods may be returned in 14 days.\n";
    expect((await go("add_policy_document", { document_id: "my-returns", content: DOC })).isError, "a new document").toBeFalsy();
    expect((await yes("update_company_playbook", { sign_off_steps: ["Old step"] })).isError, "the playbook to replace").toBeFalsy();

    const asks: [string, Record<string, unknown>, string][] = [
      ["create_order", order("AL-2"), "AL-2"],
      ["submit_draft", {}, "AL-1"],
      ["clear_draft", {}, "AL-1"],
      ["remove_member", { email: guest.email }, guest.email],
      ["invite_member", { email: "someone@example.test", role: "admin" }, "someone@example.test"],
      ["bulk_import_orders", { csv: `order_ref,sale_date,customer_email,product,quantity\nAL-3,2026-01-05,${CUSTOMER},Stapler,1` }, "1 order(s)"],
      ["add_policy_document", { document_id: "my-returns", content: "# Returns\nOwner: Sales.\n\n1. No returns.\n" }, "my-returns"],
      ["update_company_playbook", { sign_off_steps: ["New step"] }, "1 sign off steps item(s) with 1"],
    ];
    for (const [name, args, shown] of asks) {
      const question = await go(name, args);
      expect(question.structuredContent?.confirmation?.summary, `${name}: ${text(question)}`).toContain(shown);
    }

    // Nothing happened.
    for (const ref of ["AL-1", "AL-2", "AL-3"]) expect(await saved(owner.orgId, ref)).toBe(0);
    expect(await ownerRows("SELECT 1 FROM imports WHERE org_id = $1", [owner.orgId])).toHaveLength(0);
    expect((await go("view_draft", {})).structuredContent?.draft).toMatchObject({ order_ref: "AL-1" });
    expect(await env.AUTH_DB.prepare('SELECT count(*) AS n FROM "member" WHERE "organizationId" = ?1').bind(owner.orgId).first("n")).toBe(2);
    expect(await env.AUTH_DB.prepare('SELECT count(*) AS n FROM "invitation" WHERE "organizationId" = ?1').bind(owner.orgId).first("n")).toBe(0);
    expect(JSON.stringify(await go("search_sales_policy", { question: "Goods may be returned in 14 days" }))).not.toContain("No returns");

    // And each does happen on a yes.
    for (const name of ["submit_draft", "remove_member"] as const) {
      const done = await yes(name, name === "remove_member" ? { email: guest.email } : {});
      expect(done.isError, text(done)).toBeFalsy();
    }
    expect(await saved(owner.orgId, "AL-1")).toBe(1);
  }, 60_000);
});

describe("the key", () => {
  it.each([undefined, "", "short", "replace-with-another-random-32-byte-value"])("refuses to seal with %s", (key) => {
    expect(() => assertConfirmationKey(key)).toThrow("CONFIRMATION_KEY");
  });

  it("is bound to the company, the user, the tool, the arguments, the summary and the word", () => {
    const what = { tool: "t", args: { b: 1, a: 2, confirmation_token: "x" }, summary: "s", word: "w" };
    expect(bindingOf({ orgId: "o", userId: "u" }, what)).toBe('{"args":{"a":2,"b":1},"company":"o","summary":"s","tool":"t","user":"u","v":1,"word":"w"}');
  });
});
