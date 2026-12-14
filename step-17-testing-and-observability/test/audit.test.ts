import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { neonDatabase } from "../src/db";
import { askMcp, connectNewUser, mcpRequest } from "./helpers";
import { ownerRows, ownerWrite } from "./owner";
import { copyCompanyData, deleteCompanyData } from "./seed";

// SECURITY.md R10: every tool call leaves a row saying who, what, when and how
// it went, that nobody can change and that holds nothing private.

type User = Awaited<ReturnType<typeof connectNewUser>>;
interface Row {
  actor: string;
  action: string;
  outcome: string;
  detail: string | null;
  request_id: string;
}
interface Result {
  isError?: boolean;
  content: { text: string }[];
  structuredContent?: { entries?: Row[]; nextCursor?: string | null; confirmation?: { confirmation_token: string } };
}

let a: User;
let b: User;
beforeAll(async () => {
  [a, b] = [await connectNewUser(), await connectNewUser()];
  await copyCompanyData("demo-harbor-supply", a.orgId);
}, 120_000);
afterAll(() => deleteCompanyData(a.orgId), 60_000);

async function call(user: User, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const response = await askMcp(user.accessToken, "tools/call", { name, arguments: args });
  return ((await response.json()) as { result: Result }).result;
}
// The row is added after the answer goes out, so wait for it: 20 seconds or
// more, because the server gives a client that never reads its answer 10
// seconds before it writes the row (recordRejected in src/index.ts).
async function rows(orgId: string, action: string, atLeast = 1): Promise<Row[]> {
  let found: Row[] = [];
  for (let i = 0; i < 80 && found.length < atLeast; i += 1) {
    found = await ownerRows<Row>("SELECT actor, action, outcome, detail, request_id FROM audit_log WHERE org_id = $1 AND action = $2 ORDER BY at", [orgId, action]);
    if (found.length < atLeast) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return found;
}

describe("what is recorded", () => {
  it("a call that worked, one that asked, the confirmed one, and one that was refused", async () => {
    await call(a, "list_orders");
    expect(await rows(a.orgId, "list_orders")).toMatchObject([{ actor: a.userId, outcome: "ok", detail: null }]);

    const args = { email: "private-person@example.test" };
    const question = await call(a, "invite_member", args);
    await rows(a.orgId, "invite_member", 1);
    await call(a, "invite_member", { ...args, confirmation_token: question.structuredContent?.confirmation?.confirmation_token });
    await rows(a.orgId, "invite_member", 2);
    await call(a, "invite_member", { email: "other@example.test", confirmation_token: "made-up" });
    expect((await rows(a.orgId, "invite_member", 3)).map((r) => [r.outcome, r.detail])).toEqual([
      ["asked", null],
      ["ok", "confirmed_by_token"],
      ["refused", "confirmation_invalid"],
    ]);
  }, 60_000);

  it("calls that never reached their tool: bad input, an unknown tool, a missing scope", async () => {
    await call(a, "get_sales_summary", { group_by: "'; DROP TABLE sales" });
    expect(await rows(a.orgId, "get_sales_summary")).toMatchObject([{ outcome: "rejected", detail: "invalid_request" }]);
    // The name sent is the caller's text, so it isn't stored.
    await askMcp(a.accessToken, "tools/call", { name: "drop_all_tables", arguments: {} }); // never reads the answer, as a client that hangs up, so its row takes 10 seconds
    expect(await rows(a.orgId, "unknown_tool")).toMatchObject([{ outcome: "rejected" }]);

    const limited = await connectNewUser({ accept: "openid stockroom:read" });
    const response = await askMcp(limited.accessToken, "tools/call", { name: "create_order", arguments: {} });
    expect(response.status).toBe(403);
    await response.text(); // reads the answer, as a real client does, so its row comes at once
    expect(await rows(limited.orgId, "create_order")).toMatchObject([{ actor: limited.userId, outcome: "rejected", detail: "missing_scope" }]);
  }, 60_000);

  it("holds no input, result, name, email or token", async () => {
    const all = JSON.stringify(await ownerRows("SELECT * FROM audit_log WHERE org_id = $1", [a.orgId]));
    expect(all).toContain(a.userId);
    for (const secret of ["private-person", "@example", a.accessToken, "made-up", "DROP TABLE", "Aisha", "drop_all_tables"]) expect(all).not.toContain(secret);
  });
});

describe("who can change or read it", () => {
  it("the Worker's role can add rows, and can't change, delete or empty them", async () => {
    const database = neonDatabase(env.HYPERDRIVE.connectionString);
    for (const sql of ["UPDATE audit_log SET outcome = 'ok'", "DELETE FROM audit_log", "TRUNCATE audit_log"]) {
      await expect(database.forTenant({ orgId: a.orgId }, (query) => query(sql), { write: true }), sql).rejects.toMatchObject({ code: "42501" });
    }
    // Nor add one in another company's name.
    await expect(
      database.forTenant({ orgId: a.orgId }, (query) => query("INSERT INTO audit_log (org_id, actor, action, outcome, request_id) VALUES ($1, 'x', 'x', 'ok', 'x')", [b.orgId]), { write: true }),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("an owner reads their own company's, newest first, a page at a time", async () => {
    const seen: string[] = [];
    let cursor: string | null | undefined;
    for (let i = 0; i < 20; i += 1) {
      const page = (await mcpRequest(a.accessToken, "tools/call", { name: "list_audit_log", arguments: { action: "invite_member", limit: 2, ...(cursor ? { cursor } : {}) } }).then((r) => r.json())) as { result: Result };
      expect(page.result.isError, page.result.content[0]?.text).toBeFalsy();
      seen.push(...(page.result.structuredContent?.entries ?? []).map((e) => e.request_id));
      cursor = page.result.structuredContent?.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  }, 60_000);

  // Three entries a tenth of a second apart, with IDs in another order. On a
  // fast database real calls land this close together too.
  it("keeps entries from the same second in order, and skips none between pages", async () => {
    await ownerWrite(
      `INSERT INTO audit_log (org_id, entry_id, at, actor, action, outcome, request_id) VALUES
         ($1, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', '2026-01-01T00:00:00.1Z', 'x', 'same_second', 'ok', 'first'),
         ($1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2026-01-01T00:00:00.2Z', 'x', 'same_second', 'ok', 'second'),
         ($1, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '2026-01-01T00:00:00.3Z', 'x', 'same_second', 'ok', 'third')`,
      [a.orgId],
    );
    const first = await call(a, "list_audit_log", { action: "same_second", limit: 2 });
    const second = await call(a, "list_audit_log", { action: "same_second", limit: 2, cursor: first.structuredContent?.nextCursor });
    const ids = (page: Result) => page.structuredContent?.entries?.map((e) => e.request_id);
    expect([ids(first), ids(second)]).toEqual([["third", "second"], ["first"]]);
  });

  it("another company sees none of it, even with a cursor from it", async () => {
    const mine = await call(a, "list_audit_log", { limit: 1 });
    const cursor = mine.structuredContent?.nextCursor;
    expect(cursor).toBeTruthy();
    const theirs = await call(b, "list_audit_log", { cursor });
    expect(theirs.isError).toBeFalsy();
    expect(JSON.stringify(theirs)).not.toContain(a.userId);
  });

  it("a cursor that isn't one is refused", async () => {
    const result = await call(a, "list_audit_log", { cursor: btoa('["x"," OR 1=1"]') });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("cursor must be");
  });
});
