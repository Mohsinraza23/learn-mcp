import { bearerAuthChallengeResponse, getOAuthProtectedResourceMetadataUrl, OAuthError, OAuthErrorCode, requireScopes } from "@modelcontextprotocol/server";

// OAuth scopes (step 16): what the user let this APP do, chosen on the consent
// page. A token holds some of three scopes, and each tool needs exactly one.
//
// A scope is a ceiling, never a right. It limits a connection (an app the user
// trusts only to read gets a token that can't write), while the user's role in
// the membership table still decides what the person may do. Every admin tool
// checks both: a member whose token carries stockroom:admin is still refused,
// and so is an admin whose token doesn't.
//
// The tools do it with the SDK's requireScopes(), in their scopeChallenge.
// What it checks: that each scope named is in the verified token's scope claim,
// compared as exact text, before the handler runs. If one is missing, the HTTP
// answer is 403 with WWW-Authenticate: Bearer error="insufficient_scope" and
// the scope to ask for, which tells the client to sign the user in again.
// What it leaves to us:
//   - the token itself (signature, issuer, audience, expiry): requireMcpAuth;
//   - the company, the membership and the ROLE: resolveTenant and each tool;
//   - whose rows a call may touch: the tenant router and row-level security;
//   - every method except tools/call, resources/read and prompts/get, which
//     missingMethodScopes below covers.

export const READ = "stockroom:read";
export const WRITE = "stockroom:write";
export const ADMIN = "stockroom:admin";
export const STOCKROOM_SCOPES = [READ, WRITE, ADMIN] as const;
export type Scope = (typeof STOCKROOM_SCOPES)[number];

// The one list of what each tool needs. A tool missing from it doesn't
// compile (scopeFor), and test/scopes.test.ts checks every tool the server
// really offers is refused without its scope.
export const TOOL_SCOPES = {
  // Reads of the company's own data (staff and managers).
  list_my_companies: READ,
  list_stock: READ,
  get_product: READ,
  list_suppliers: READ,
  get_inventory_kpis: READ,
  open_reorder_form: READ,
  view_po_draft: READ,
  list_purchase_orders: READ,
  get_purchase_order: READ,
  get_company_settings: READ,
  // Changes to the company's inventory. Manager-only ones (decide, cancel,
  // write-offs, the catalog) check the role as well, inside each tool.
  record_stock_movement: WRITE,
  add_to_po_draft: WRITE,
  clear_po_draft: WRITE,
  submit_po_draft: WRITE,
  confirm_delivery: WRITE,
  decide_purchase_order: WRITE,
  cancel_purchase_order: WRITE,
  upsert_product: WRITE,
  upsert_supplier: WRITE,
  // Running the company. The role is checked as well, inside each tool.
  list_company_members: ADMIN,
  list_audit_log: ADMIN,
  invite_member: ADMIN,
  remove_member: ADMIN,
  update_company_settings: ADMIN,
} as const satisfies Record<string, Scope>;
export type ToolName = keyof typeof TOOL_SCOPES;

export const isToolName = (name: unknown): name is ToolName => typeof name === "string" && Object.hasOwn(TOOL_SCOPES, name);

// For a tool's scopeChallenge.
export const scopeFor = (tool: ToolName) => requireScopes(TOOL_SCOPES[tool]);

// The methods requireScopes can't sit in front of. (Step 20's Tasks, Events
// and Skills methods went with those extras: NOTES.md, section 6.)
// Listing tools, pings and discovery need no scope: they show no company data.
const METHOD_SCOPES: Readonly<Record<string, Scope>> = {
  "resources/list": READ,
  "resources/read": READ,
};

// The scopes a request still needs for its methods, given what its token has.
export function missingMethodScopes(methods: readonly string[], granted: readonly string[]): Scope[] {
  const needed = methods.map((m) => (Object.hasOwn(METHOD_SCOPES, m) ? METHOD_SCOPES[m] : undefined)).filter((s): s is Scope => s !== undefined);
  return [...new Set(needed)].filter((scope) => !granted.includes(scope));
}

// The same 403 the SDK sends for a tool, so a client handles both alike.
export function insufficientScopeResponse(scopes: readonly Scope[], resource: string): Response {
  return bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InsufficientScope, `This needs the ${scopes.join(" and ")} scope, which this connection was not given.`), {
    requiredScopes: [...scopes],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(resource)),
  });
}
