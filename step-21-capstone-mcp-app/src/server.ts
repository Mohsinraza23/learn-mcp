import { McpServer } from "@modelcontextprotocol/server";
import { registerInventoryTools } from "./inventory/tools";
import { registerCompanyTools, type ToolDeps } from "./tools";
import { registerWidgetResources } from "./widgets/resources";

// The handler calls this for every request, with:
// - tenant: the request's tenant context (src/tenant.ts). The company the user
//   chose when they connected, the user, their current role, the company's
//   tier and the request ID. index.ts resolves it once from the verified
//   token and the membership table before this runs, and every handler
//   registered here gets this same one. None of them ever takes a user or
//   company as input.
// - listMembers: reads a page of a company's members (from D1), for the admin tool.
// - database: Neon Postgres, the business database, through the tenant router.
// - directory: memberships and invitations (Better Auth's adapter).
// - userState: the caller's own Durable Object (rate limit, confirmations,
//   purchase-order draft).
// - approvals: starts and wakes the purchase-order approval Workflow runs.
//
// Stockroom Inventory (step 21): the company tools kept from step 16, the
// inventory tools (src/inventory/tools.ts) and their four screens.
export function createServer(deps: ToolDeps): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-21",
    version: "1.0.0",
  });

  registerCompanyTools(server, deps);
  registerInventoryTools(server, deps);
  registerWidgetResources(server);

  return server;
}
