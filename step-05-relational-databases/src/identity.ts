import type { AuthInfo } from "@modelcontextprotocol/server";
import { ORG_CLAIM } from "./auth/config";

// Who is calling, for one request. Built only by resolveIdentity() below from
// a verified access token and the membership table, never from anything a
// tool, resource or prompt receives as input.
export interface Identity {
  // The signed-in user (the token's subject).
  readonly userId: string;
  // The company they chose when they connected (the token's org_id claim).
  readonly orgId: string;
  // Their role in that company right now, read from D1 on this request.
  readonly role: Role;
  // Owners and admins may do admin things; members may not.
  readonly isAdmin: boolean;
}

// Better Auth's organization roles. Our checks treat owner as admin.
export type Role = "owner" | "admin" | "member";

export type IdentityResult =
  | { ok: true; identity: Identity }
  | { ok: false; reason: string };

// Turns verified token claims into an Identity. requireMcpAuth has already
// checked the token's signature, issuer, audience and expiry; this adds the
// two checks only our server can make: which company the token is for, and
// whether the user still belongs to it and with which role.
//
// The role is looked up here on every request instead of being written into
// the token, so removing someone or changing their role takes effect on
// their very next call, not when their token expires.
export async function resolveIdentity(
  claims: Record<string, unknown>,
  db: D1Database,
): Promise<IdentityResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || userId === "") {
    return { ok: false, reason: "This access token does not name a user. Reconnect the server to sign in again." };
  }
  if (typeof orgId !== "string" || orgId === "") {
    return { ok: false, reason: "This access token does not name a company. Reconnect the server and choose a company." };
  }

  const row = await db
    .prepare('SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2 LIMIT 1')
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) {
    return {
      ok: false,
      reason:
        "You are no longer a member of the company this connection was made for. Ask an admin of that company to add you back, or reconnect the server and choose another company.",
    };
  }

  const role = toRole(row.role);
  return { ok: true, identity: { userId, orgId, role, isAdmin: role === "owner" || role === "admin" } };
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

// The MCP SDK carries per-request auth from the HTTP layer to the server
// factory as an AuthInfo. Our Identity travels in its `extra` field.
export function toAuthInfo(
  token: string,
  claims: Record<string, unknown>,
  identity: Identity,
  resource: string,
): AuthInfo {
  const clientId = typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : "";
  return {
    token,
    clientId,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(resource),
    extra: { identity },
  };
}

// Reads the Identity back out in the server factory. A request without one
// can only mean /mcp was reached without going through the token check, which
// is a bug, so it fails loudly instead of running tools with no user.
export function identityFromAuthInfo(authInfo: AuthInfo | undefined): Identity {
  const identity = authInfo?.extra?.identity;
  if (!isIdentity(identity)) {
    throw new Error("No verified identity on this MCP request: /mcp must be served through the token check.");
  }
  return identity;
}

function isIdentity(value: unknown): value is Identity {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.userId === "string" &&
    typeof v.orgId === "string" &&
    (v.role === "owner" || v.role === "admin" || v.role === "member") &&
    typeof v.isAdmin === "boolean"
  );
}

// The answer when the token is valid but the user may not use it: a 403, with
// a JSON-RPC error whose message says what to do next.
export function forbiddenResponse(reason: string): Response {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: reason } },
    { status: 403 },
  );
}
