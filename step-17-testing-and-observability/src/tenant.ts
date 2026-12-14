import type { AuthInfo } from "@modelcontextprotocol/server";
import type { CallRecorder } from "./audit";
import { z } from "zod";
import { ORG_CLAIM } from "./auth/config";
import { BINDING_NAME } from "./tenant-databases";

// The one tenant context of a request, and the helpers that put the company
// into every name and message the server makes (TENANCY.md, section 5).
//
// The rules this module keeps (book lessons 18.10 and 18.12):
// - The company comes only from the verified access token's org_id claim,
//   chosen by the user when they connected. A token speaks for that one
//   company for its whole life; to work in another, the user reconnects.
// - Membership and role are read from the membership table on every request,
//   so a removed member or a demoted admin loses access on their next call,
//   not when their token runs out.
// - Membership decides which company's data a call may touch; the role
//   decides what the call may do there.
// - Nothing a tool, resource or prompt receives as input can reach the
//   context: no handler takes an org_id or user_id.

// Better Auth's organization roles. Our checks treat owner as admin.
export type Role = "owner" | "admin" | "member";

// Where a company's business data lives (TENANCY.md, section 2): shared
// tables with row-level security, or its own dedicated Neon database.
export type Tier = "shared" | "dedicated";

// Who is calling and for which company, for one request. Frozen when it is
// built, so no handler can change it for the handlers after it.
export interface TenantContext {
  // The company the token was issued for (its org_id claim).
  readonly orgId: string;
  // The signed-in user (the token's subject).
  readonly userId: string;
  // Their role in that company right now, read from D1 on this request.
  readonly role: Role;
  // Which kind of database holds the company's data.
  readonly tier: Tier;
  // For the dedicated tier, the Hyperdrive binding of the company's own
  // database (from D1's tenants table); null for the shared tier. Only the
  // tenant router (src/tenant-router.ts) reads it; tools never do.
  readonly databaseBinding: string | null;
  // A new random ID for this request, so its log lines and any background
  // work it starts can be matched up later. It names no one.
  readonly requestId: string;
}

// Owners and admins may do admin things; members may not.
export function isAdmin(tenant: Pick<TenantContext, "role">): boolean {
  return tenant.role === "owner" || tenant.role === "admin";
}

// Where a company's data lives: its tier and, for the dedicated tier, its
// database's binding.
export interface TenantPlacement {
  tier: Tier;
  databaseBinding: string | null;
}

// A tenants row that doesn't make sense. D1's CHECKs should make this
// impossible; if one ever gets through, the request fails (503) instead of
// guessing the shared tier, where an enterprise company's data isn't.
export class TenantPlacementError extends Error {}

// Checks a company's tenants row (D1 migration 0002) before trusting it. No row
// means the shared tier.
export function placementFrom(row: { tier: string | null; database_binding: string | null }): TenantPlacement {
  if (row.tier === null && row.database_binding === null) return { tier: "shared", databaseBinding: null };
  if (row.tier === "shared" && row.database_binding === null) return { tier: "shared", databaseBinding: null };
  if (row.tier === "dedicated" && typeof row.database_binding === "string" && BINDING_NAME.test(row.database_binding)) {
    return { tier: "dedicated", databaseBinding: row.database_binding };
  }
  throw new TenantPlacementError("The company's tenants row is not valid.");
}

// The one D1 query of every MCP request: the caller's membership and role in
// the token's company, and that company's tier, read together. LEFT JOIN, so
// a company with no tenants row still finds the member (and is shared tier);
// no member row means no row at all, so a stranger's token never learns a
// company's tier.
export const MEMBER_AND_TIER_SQL = `SELECT m."role" AS role, t."tier" AS tier, t."database_binding" AS database_binding
  FROM "member" AS m
  LEFT JOIN "tenants" AS t ON t."org_id" = m."organizationId"
  WHERE m."userId" = ?1 AND m."organizationId" = ?2
  LIMIT 1`;

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; reason: string };

// Builds the tenant context from verified token claims. requireMcpAuth has
// already checked the token's signature, issuer, audience and expiry; this
// adds the checks only our server can make: which company the token is for,
// whether the user still belongs to it and with which role, and where that
// company's data lives. A D1 failure throws, and serveMcp answers 503.
export async function resolveTenant(
  claims: Record<string, unknown>,
  db: D1Database,
  options: { requestId?: string } = {},
): Promise<TenantResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || userId === "") {
    return { ok: false, reason: "This access token does not name a user. Reconnect the server to sign in again." };
  }
  if (typeof orgId !== "string" || orgId === "") {
    return { ok: false, reason: "This access token does not name a company. Reconnect the server and choose a company." };
  }

  // Read on every request, never taken from the token, so a removal, a
  // demotion or a move to another tier takes effect on the very next call.
  const row = await db
    .prepare(MEMBER_AND_TIER_SQL)
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null; database_binding: string | null }>();
  if (!row) {
    return {
      ok: false,
      reason:
        "You are no longer a member of the company this connection was made for. Ask an admin of that company to add you back, or reconnect the server and choose another company.",
    };
  }

  const { tier, databaseBinding } = placementFrom(row);
  const tenant: TenantContext = Object.freeze({
    orgId,
    userId,
    role: toRole(row.role),
    tier,
    databaseBinding,
    requestId: options.requestId ?? crypto.randomUUID(),
  });
  return { ok: true, tenant };
}

// Better Auth stores a member's roles as a comma-separated list, such as
// "admin" or "admin,member". We keep the strongest one. Anything we don't know
// counts as member, the least privileged role.
export function toRole(stored: string): Role {
  const roles = new Set(stored.split(",").map((r) => r.trim()));
  if (roles.has("owner")) return "owner";
  if (roles.has("admin")) return "admin";
  return "member";
}

// ---- Carrying the context from the HTTP layer to the handlers ----------------

// The MCP SDK carries per-request auth from the HTTP layer to the server
// factory as an AuthInfo. The tenant context travels in its `extra` field.
//
// The access token itself stops here (step 16). AuthInfo has a required token
// field, and it is left empty on purpose: no handler needs the token, and one
// that never sees it can't log it, return it or pass it on to another service.
export function toAuthInfo(claims: Record<string, unknown>, tenant: TenantContext, resource: string, call: CallRecorder): AuthInfo {
  const clientId = typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : "";
  return {
    token: "",
    clientId,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(resource),
    extra: { tenant, call },
  };
}

// Reads the tenant context back out in the server factory. A request without
// one can only mean /mcp was reached without going through the token check,
// which is a bug, so it fails loudly instead of running handlers for no one.
export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
  const tenant = authInfo?.extra?.tenant;
  if (!isTenantContext(tenant)) {
    throw new Error("No verified tenant on this MCP request: /mcp must be served through the token check.");
  }
  return tenant;
}

// The request's audit recorder travels the same way (step 16). Missing means
// the same bug, and an unrecorded call must not run.
export function callFromAuthInfo(authInfo: AuthInfo | undefined): CallRecorder {
  const call = authInfo?.extra?.call;
  if (typeof call !== "object" || call === null || typeof (call as CallRecorder).record !== "function") {
    throw new Error("No audit recorder on this MCP request: /mcp must be served through serveMcp.");
  }
  return call as CallRecorder;
}

function isTenantContext(value: unknown): value is TenantContext {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    isId(v.orgId) &&
    isId(v.userId) &&
    isId(v.requestId) &&
    (v.role === "owner" || v.role === "admin" || v.role === "member") &&
    ((v.tier === "shared" && v.databaseBinding === null) || (v.tier === "dedicated" && isId(v.databaseBinding)))
  );
}

const isId = (value: unknown): value is string => typeof value === "string" && value !== "";

// The answer when the token is valid but the user may not use it: a 403, with
// a JSON-RPC error whose message says what to do next.
export function forbiddenResponse(reason: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: reason } }, { status: 403 });
}

// The answer when the company's placement can't be read (the database didn't
// answer): a 503 that says to try again, rather than a guess at the tier.
export function unavailableResponse(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32603, message: "The Stockroom server could not look up your company's settings just now. Try again in a few seconds." },
    },
    { status: 503, headers: { "Retry-After": "5" } },
  );
}

// ---- Tenant-scoped names ------------------------------------------------------

// A Workers KV key (or cache key) that belongs to one company:
// tenantKey(ctx, "settings") is "org:<orgId>:settings". Every key the server
// stores goes through here, so two companies can never share an entry.
//
// Each part is URI-encoded, so a ":" inside a part can't make two different
// lists of parts produce the same key ("a:b" stays apart from "a", "b").
export function tenantKey(tenant: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!isId(tenant.orgId)) throw new Error("tenantKey needs a company.");
  if (parts.length === 0 || parts.some((part) => typeof part !== "string" || part === "")) {
    throw new Error("tenantKey needs at least one non-empty part after the company.");
  }
  return ["org", tenant.orgId, ...parts].map(encodeURIComponent).join(":");
}

// The name of a Durable Object (step 11 onward). Per-user state, such as a
// draft order or a rate limit, is named for the company and the user:
// "org:<orgId>:user:<userId>". Company-wide state is named for the company
// alone: "org:<orgId>". Always from the verified context, never from input.
export function tenantObjectName(tenant: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  if (!isId(tenant.orgId) || (scope === "user" && !isId(tenant.userId))) {
    throw new Error("tenantObjectName needs a company and, for per-user state, a user.");
  }
  const parts = scope === "user" ? ["org", tenant.orgId, "user", tenant.userId] : ["org", tenant.orgId];
  return parts.map(encodeURIComponent).join(":");
}

// ---- The tenant envelope ------------------------------------------------------

// What every queue message, Workflow run, task and event carries (steps 12 to
// 15): who started it, for which company, and from which request. The handler
// checks the envelope with tenantEnvelopeSchema, then re-checks the user's
// current membership and role before each consequential action, because the
// work may run long after the request and the user may have been removed.
export const tenantEnvelopeSchema = z.strictObject({
  orgId: z.string().min(1).max(200),
  userId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(200),
});
export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

// The envelope for work started by this request.
export function tenantEnvelope(tenant: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
}
