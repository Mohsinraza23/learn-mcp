import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { connectNewUser, connectToCompany, mcpRequest } from "./helpers";

// People and companies for the inventory tests (step 21). Every test makes
// its own companies through the real sign-in, so no test sees another's data,
// and every call goes through /mcp with a real access token: the scope, the
// tenant, the role and row-level security are all on the path.

export type User = Awaited<ReturnType<typeof connectNewUser>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool results vary by tool
export type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> };

// A new company, and its owner (a manager).
export const newCompany = (): Promise<User> => connectNewUser();

// Another person in the same company, with a role: member is staff, admin is
// a manager.
export async function colleague(owner: User, role: "admin" | "member"): Promise<User> {
  const person = await connectNewUser();
  await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), owner.orgId, person.userId, role, new Date().toISOString())
    .run();
  return { ...person, orgId: owner.orgId, accessToken: await connectToCompany(person.browser, owner.orgId) };
}

export const setRole = (user: User, role: string) =>
  env.AUTH_DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind(role, user.userId, user.orgId).run();
export const removeMember = (user: User) =>
  env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(user.userId, user.orgId).run();

// One tool call. Confirmations are answered yes automatically (helpers.ts
// mcpRequest takes the two-call path), so a test reads the final answer.
export async function call(user: User, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const response = await mcpRequest(user.accessToken, "tools/call", { name, arguments: args });
  expect(response.status, name).toBe(200);
  const message = (await response.json()) as { result?: Result; error?: { message: string } };
  expect(message.error, `${name}: ${message.error?.message}`).toBeUndefined();
  return message.result as Result;
}

// A call that must succeed.
export async function ok(user: User, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  const result = await call(user, name, args);
  expect(result.isError, `${name}: ${result.content[0]?.text}`).toBeFalsy();
  return result;
}

export const ref = () => crypto.randomUUID();

// A small catalog, made through the manager tools:
// - A4-BOX from Paper Co: reorder at 10, reorder 40, 12 in stock.
// - PEN-BLK from Paper Co: reorder at 5, reorder 100, 50 in stock.
// - STAPLER from Office Hub (lead time 5 days): reorder at 2, reorder 4, 1 in stock (low).
export async function stockUp(manager: User): Promise<void> {
  await ok(manager, "upsert_supplier", { name: "Paper Co", lead_time_days: 3, payment_terms: "Net 30" });
  await ok(manager, "upsert_supplier", { name: "Office Hub", lead_time_days: 5 });
  await ok(manager, "upsert_product", { sku: "A4-BOX", name: "A4 paper, box of 5 reams", unit: "box", unit_cost: "24.50", reorder_point: 10, reorder_qty: 40, supplier: "Paper Co" });
  await ok(manager, "upsert_product", { sku: "PEN-BLK", name: "Black pen", unit_cost: "0.40", reorder_point: 5, reorder_qty: 100, supplier: "Paper Co" });
  await ok(manager, "upsert_product", { sku: "STAPLER", name: "Stapler", unit_cost: "7.00", reorder_point: 2, reorder_qty: 4, supplier: "Office Hub" });
  await ok(manager, "record_stock_movement", { sku: "A4-BOX", kind: "receive", quantity: 12, request_ref: ref() });
  await ok(manager, "record_stock_movement", { sku: "PEN-BLK", kind: "receive", quantity: 50, request_ref: ref() });
  await ok(manager, "record_stock_movement", { sku: "STAPLER", kind: "receive", quantity: 1, request_ref: ref() });
}

// A staff member's draft of 40 A4-BOX, submitted: returns the order number.
export async function submitA4Order(staff: User): Promise<string> {
  await ok(staff, "add_to_po_draft", { lines: [{ sku: "A4-BOX", quantity: 40 }] });
  const submitted = await ok(staff, "submit_po_draft", { note: "Leave at the back door" });
  return submitted.structuredContent?.order.po_number as string;
}
