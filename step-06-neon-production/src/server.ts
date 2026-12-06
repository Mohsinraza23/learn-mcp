import { McpServer } from "@modelcontextprotocol/server";
import { registerSalesTools } from "./sales/tools";
import { registerCompanyTools, type ToolDeps } from "./tools";

// The handler calls this for every request, with:
// - identity: who is calling. The user, the company they chose when they
//   connected, and their current role. index.ts builds it from the verified
//   token and the membership table before this runs, so every tool handler
//   can rely on it. None of them ever takes a user or company as input.
// - listMembers: reads a page of a company's members (from D1), for the admin tool.
// - database: Neon Postgres, the business database, read by the sales tools
//   (src/sales/) inside read-only transactions.
//
// The notes tools, resources and prompt from steps 2 to 4 are gone: step 5
// replaces the notes with sales data in Neon.
export function createServer(deps: ToolDeps): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "1.0.0",
  });

  registerSalesTools(server, deps);
  registerCompanyTools(server, deps);

  return server;
}
