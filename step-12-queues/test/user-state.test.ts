import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, RATE_LIMIT, userStateFor } from "../src/user-state";

// The UserState Durable Object on its own (step 11): the rate limit under
// truly simultaneous calls, the draft's submit lock, and the 24-hour alarm.
// Each test uses its own random user, so its own object.

const someone = () => ({ orgId: `org-${crypto.randomUUID()}`, userId: `user-${crypto.randomUUID()}` });
const stubOf = (tenant: { orgId: string; userId: string }) => env.USER_STATE.getByName(tenantObjectName(tenant));

describe("rate limit", () => {
  it(`lets exactly ${RATE_LIMIT.calls} of many truly simultaneous calls through`, async () => {
    const state = userStateFor(env.USER_STATE, someone());
    // All sent at once, without waiting for any answer.
    const decisions = await Promise.all(Array.from({ length: 35 }, () => state.takeToken()));
    const allowed = decisions.filter((d) => d.ok);
    const refused = decisions.filter((d) => !d.ok);
    expect(allowed).toHaveLength(RATE_LIMIT.calls);
    expect(refused).toHaveLength(35 - RATE_LIMIT.calls);
    for (const d of refused) {
      if (d.ok) continue;
      expect(d.retryAfterMs).toBeGreaterThan(0);
      expect(d.retryAfterMs).toBeLessThanOrEqual(RATE_LIMIT.windowMs);
    }
  });

  it("lets calls through again once the oldest leave the one-minute window", async () => {
    const tenant = someone();
    const state = userStateFor(env.USER_STATE, tenant);
    for (let i = 0; i < RATE_LIMIT.calls; i++) expect((await state.takeToken()).ok).toBe(true);
    expect((await state.takeToken()).ok).toBe(false);
    // Move every recorded call back by a minute, as if the time had passed.
    await runInDurableObject(stubOf(tenant), (_instance, ctx) => {
      ctx.storage.sql.exec("UPDATE rate_hits SET at_ms = at_ms - ?", RATE_LIMIT.windowMs);
    });
    expect((await state.takeToken()).ok).toBe(true);
  });

  it("counts each user apart", async () => {
    const [a, b] = [userStateFor(env.USER_STATE, someone()), userStateFor(env.USER_STATE, someone())];
    for (let i = 0; i < RATE_LIMIT.calls; i++) await a.takeToken();
    expect((await a.takeToken()).ok).toBe(false);
    expect((await b.takeToken()).ok).toBe(true);
  });
});

describe("draft and submit lock", () => {
  it("sets, replaces and removes lines, keeping their order", async () => {
    const state = userStateFor(env.USER_STATE, someone());
    await state.updateDraft({ customerEmail: "a@example.com", lines: [{ product: "Stapler", quantity: 2 }, { product: "Pens", quantity: 1 }] });
    await state.updateDraft({ lines: [{ product: "Stapler", quantity: 5 }, { product: "Paper", quantity: 3 }] });
    await state.updateDraft({ lines: [{ product: "Pens", quantity: 0 }] });
    const draft = await state.viewDraft();
    expect(draft?.lines).toEqual([
      { product: "Stapler", quantity: 5 },
      { product: "Paper", quantity: 3 },
    ]);
    expect(draft?.customerEmail).toBe("a@example.com");
  });

  it("refuses a 51st product and leaves the draft as it was", async () => {
    const state = userStateFor(env.USER_STATE, someone());
    await state.updateDraft({ lines: Array.from({ length: 50 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) });
    const result = await state.updateDraft({ customerEmail: "x@example.com", lines: [{ product: "One more", quantity: 1 }] });
    expect(result).toEqual({ ok: false, reason: "too_many_lines" });
    const draft = await state.viewDraft();
    expect(draft?.lines).toHaveLength(50);
    expect(draft?.customerEmail).toBeNull();
  });

  it("keeps one order number for every submit until it finishes, and locks the draft meanwhile", async () => {
    const state = userStateFor(env.USER_STATE, someone());
    await state.updateDraft({ customerEmail: "a@example.com", lines: [{ product: "Stapler", quantity: 1 }] });
    const [first, second] = await Promise.all([state.beginSubmit(), state.beginSubmit()]);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.submitRef).toBe(first.submitRef);
    expect(first.submitRef).toMatch(/^D-[0-9A-F]{12}$/);
    expect(await state.updateDraft({ lines: [{ product: "Pens", quantity: 1 }] })).toEqual({ ok: false, reason: "submitting" });

    // abortSubmit unlocks; a generated number is made again next time.
    await state.abortSubmit(first.submitRef);
    expect((await state.updateDraft({ orderRef: "HS-9001" })).ok).toBe(true);
    const third = await state.beginSubmit();
    expect(third.ok && third.submitRef).toBe("HS-9001");

    // finishSubmit with the wrong number does nothing; with the right one, clears.
    expect(await state.finishSubmit("HS-OTHER")).toBe(false);
    expect(await state.finishSubmit("HS-9001")).toBe(true);
    expect(await state.viewDraft()).toBeNull();
  });

  it("won't submit an empty draft or one without a customer", async () => {
    const state = userStateFor(env.USER_STATE, someone());
    expect(await state.beginSubmit()).toEqual({ ok: false, reason: "empty" });
    await state.updateDraft({ lines: [{ product: "Stapler", quantity: 1 }] });
    expect(await state.beginSubmit()).toEqual({ ok: false, reason: "no_customer" });
  });
});

describe("the 24-hour alarm", () => {
  it("is set 24 hours after each change, and cleared with the draft", async () => {
    const tenant = someone();
    const state = userStateFor(env.USER_STATE, tenant);
    const before = Date.now();
    await state.updateDraft({ lines: [{ product: "Stapler", quantity: 1 }] });
    const alarm = await runInDurableObject(stubOf(tenant), (_instance, ctx) => ctx.storage.getAlarm());
    expect(alarm).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(alarm).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS);
    await state.clearDraft();
    expect(await runInDurableObject(stubOf(tenant), (_instance, ctx) => ctx.storage.getAlarm())).toBeNull();
  });

  it("clears a draft untouched for 24 hours", async () => {
    const tenant = someone();
    const state = userStateFor(env.USER_STATE, tenant);
    await state.updateDraft({ customerEmail: "a@example.com", lines: [{ product: "Stapler", quantity: 1 }] });
    // Age the draft by 24 hours and a minute.
    await runInDurableObject(stubOf(tenant), (_instance, ctx) => {
      ctx.storage.sql.exec("UPDATE draft SET updated_at = updated_at - ?", DRAFT_TTL_MS + 60_000);
    });
    expect(await runDurableObjectAlarm(stubOf(tenant))).toBe(true);
    expect(await state.viewDraft()).toBeNull();
  });

  it("keeps a draft changed since the alarm was set, and sets the alarm again", async () => {
    const tenant = someone();
    const state = userStateFor(env.USER_STATE, tenant);
    await state.updateDraft({ lines: [{ product: "Stapler", quantity: 1 }] });
    expect(await runDurableObjectAlarm(stubOf(tenant))).toBe(true);
    expect((await state.viewDraft())?.lines).toEqual([{ product: "Stapler", quantity: 1 }]);
    const alarm = await runInDurableObject(stubOf(tenant), (_instance, ctx) => ctx.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
  });
});
