import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { neonDatabase } from "../../src/db";
import { dedicatedDatabasesFrom, tenantRouter } from "../../src/tenant-router";
import { connectNewUser, mcpRequest } from "../helpers";
import { copyCompanyData, deleteCompanyData, seedImport } from "../seed";

// The two companies of the cross-tenant suite (TENANCY.md, "Proof"):
//   A  shared tier:    a copy of Harbor Street Supplies in the shared database;
//   B  dedicated tier: a copy of Cedar Lane Grocers in its own database
//                      (TENANT_DB_ENTERPRISE), with a D1 tenants row saying so.
// Each has names no other company uses (markers), so any leak shows as text.
// Every test runs in both directions: A against B, and B against A.

export type User = Awaited<ReturnType<typeof connectNewUser>>;

export interface Company {
  label: "A (shared)" | "B (dedicated)";
  user: User;
  orgId: string;
  // The owner connection string of the database that holds its rows.
  ownerUrl: string;
  // Text only this company's data contains.
  markers: string[];
  customerEmail: string;
  product: string;
  settingsThreshold: string;
}

export const ENTERPRISE_BINDING = "TENANT_DB_ENTERPRISE";

export async function setUpCompanies(): Promise<{ a: Company; b: Company }> {
  const [userA, userB] = [await connectNewUser(), await connectNewUser()];
  await copyCompanyData("demo-harbor-supply", userA.orgId);
  await copyCompanyData("demo-cedar-grocers", userB.orgId, env.TEST_ENTERPRISE_OWNER_DATABASE_URL);
  // Rows in the import tables (migration 0012) too, for the positive controls.
  await seedImport(userA.orgId);
  await seedImport(userB.orgId, env.TEST_ENTERPRISE_OWNER_DATABASE_URL);
  await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?1, 'dedicated', ?2)`)
    .bind(userB.orgId, ENTERPRISE_BINDING)
    .run();
  const a: Company = {
    label: "A (shared)",
    user: userA,
    orgId: userA.orgId,
    ownerUrl: env.TEST_OWNER_DATABASE_URL,
    // Not "Aisha Khan": the Cedar demo data has a customer of that name too.
    markers: ["HS-10", "Bilal Ahmed", "Sara Malik", "sara.malik@example.com", "Stapler", "Copy paper", "Ballpoint pens", userA.orgId, userA.email],
    customerEmail: "bilal.ahmed@example.com",
    product: "Stapler",
    settingsThreshold: "100.00",
  };
  const b: Company = {
    label: "B (dedicated)",
    user: userB,
    orgId: userB.orgId,
    ownerUrl: env.TEST_ENTERPRISE_OWNER_DATABASE_URL,
    markers: ["CL-50", "Hina Raza", "Usman Tariq", "hina.raza@example.com", "Basmati rice", "Cooking oil", userB.orgId, userB.email],
    customerEmail: "hina.raza@example.com",
    product: "Basmati rice 5kg",
    settingsThreshold: "50.00",
  };
  return { a, b };
}

export async function tearDownCompanies(a: Company | undefined, b: Company | undefined): Promise<void> {
  if (a) await deleteCompanyData(a.orgId);
  if (b) {
    await deleteCompanyData(b.orgId, env.TEST_ENTERPRISE_OWNER_DATABASE_URL);
    await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "org_id" = ?1').bind(b.orgId).run();
  }
}

// The Worker's own data layer: the tenant router over the shared database and
// every dedicated one, exactly as src/index.ts builds it.
export const workerDatabase = () => tenantRouter(neonDatabase(env.HYPERDRIVE.connectionString), dedicatedDatabasesFrom(env));

// A tenant context as resolveTenant builds it, for the database-level checks.
export const routedTenant = (company: Company) =>
  company.label === "A (shared)"
    ? ({ orgId: company.orgId, tier: "shared", databaseBinding: null } as const)
    : ({ orgId: company.orgId, tier: "dedicated", databaseBinding: ENTERPRISE_BINDING } as const);

export type ToolResult = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };

export async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args });
  expect(response.status, name).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

// Fails if any of the other company's markers shows up in what `self` got back.
// `sentByTest` is text the test itself put in the request (such as a guessed
// order number), so its echo in the answer isn't a leak.
export function expectNothingOf(other: Company, seen: unknown, where: string, sentByTest: string[] = []): void {
  let text = typeof seen === "string" ? seen : JSON.stringify(seen);
  for (const sent of sentByTest) text = text.replaceAll(sent, "<sent by the test>");
  for (const marker of other.markers) expect(text, `${where} showed ${other.label}'s "${marker}"`).not.toContain(marker);
}

// Both directions, for describe.each.
export const DIRECTIONS = [
  ["A (shared) against B (dedicated)", "a", "b"],
  ["B (dedicated) against A (shared)", "b", "a"],
] as const;
