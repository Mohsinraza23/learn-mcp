import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import { connectNewUser, mcpRequest } from "../helpers";

// UserState across the company line (step 11). An object's name is
// org:<orgId>:user:<userId>, from the verified token only, so the same user
// ID in two companies (a person who belongs to both, or two IDs that happen to
// match) gets two separate objects: two drafts and two rate limits.

describe("UserState names", () => {
  it("never gives the same user ID in two companies the same object", async () => {
    const userId = `user-${crypto.randomUUID()}`;
    const a = { orgId: `org-a-${crypto.randomUUID()}`, userId };
    const b = { orgId: `org-b-${crypto.randomUUID()}`, userId };
    expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
    expect(env.USER_STATE.idFromName(tenantObjectName(a)).equals(env.USER_STATE.idFromName(tenantObjectName(b)))).toBe(false);

    const [inA, inB] = [userStateFor(env.USER_STATE, a), userStateFor(env.USER_STATE, b)];
    await inA.updateDraft({ customerEmail: "only-in-a@example.com", lines: [{ product: "A's product", quantity: 7 }] });
    // Company B's object has no draft, and its rate limit is untouched.
    expect(await inB.viewDraft()).toBeNull();
    for (let i = 0; i < 20; i++) await inA.takeToken();
    expect((await inA.takeToken()).ok).toBe(false);
    expect((await inB.takeToken()).ok).toBe(true);
  });

  it("can't be steered by a ':' inside an ID", () => {
    // Each part is URI-encoded, so these two can't produce the same name.
    expect(tenantObjectName({ orgId: "a:user:b", userId: "c" })).not.toBe(tenantObjectName({ orgId: "a", userId: "b:user:c" }));
  });
});

describe("draft tools across companies, through the Worker", () => {
  it("shows each user only their own draft, and takes no company or user from input", async () => {
    const [alice, bob] = [await connectNewUser(), await connectNewUser()];
    const call = async (token: string, name: string, args: Record<string, unknown>) => {
      const response = await mcpRequest(token, "tools/call", { name, arguments: args });
      expect(response.status).toBe(200);
      return ((await response.json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: { draft: unknown } } }).result;
    };

    const added = await call(alice.accessToken, "add_to_draft", { customer_email: "alice-customer@example.com", lines: [{ product: "Alice-only widget", quantity: 3 }] });
    expect(added.isError).toBeFalsy();
    const bobView = await call(bob.accessToken, "view_draft", {});
    expect(bobView.structuredContent?.draft).toBeNull();
    expect(JSON.stringify(bobView)).not.toContain("Alice-only widget");

    // Naming Alice's company or user in the arguments is refused outright.
    for (const extra of [{ org_id: alice.orgId }, { user_id: alice.userId }]) {
      const refused = await call(bob.accessToken, "view_draft", extra);
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).not.toContain("Alice-only widget");
    }
  }, 60_000);
});
