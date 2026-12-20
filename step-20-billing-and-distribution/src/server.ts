import { McpServer, type ServerCapabilities } from "@modelcontextprotocol/server";
import { registerBillingTools } from "./billing/tools";
import { registerDraftTools } from "./drafts/tools";
import { EVENTS_CAPABILITY, registerEventMethods } from "./events/protocol";
import { registerEventTools } from "./events/tools";
import { registerImportTools } from "./imports/tools";
import { registerPolicyTools } from "./policies/tools";
import { registerReportTasks } from "./reports/tasks";
import { registerReportTools } from "./reports/tools";
import { registerSalesTools } from "./sales/tools";
import { registerSkills } from "./skills";
import { TASKS_CAPABILITY } from "./tasks/protocol";
import { registerCompanyTools, type ToolDeps } from "./tools";
import { registerWidgetResources } from "./widgets/resources";

// The handler calls this for every request, with:
// - tenant: the request's tenant context (src/tenant.ts). The company the user
//   chose when they connected, the user, their current role, the company's
//   tier and the request ID. index.ts resolves it once from the verified
//   token and the membership table before this runs, and every handler
//   registered here gets this same one. None of them ever takes a user or
//   company as input. The only resources are the four widgets (steps 9 and 14),
//   which are the same HTML for everyone and read no data, and the skill
//   files (step 10, src/skills/), which are per company; there are no prompts.
// - listMembers: reads a page of a company's members (from D1), for the admin tool.
// - database: Neon Postgres, the business database, through the tenant router.
// - settings and directory: the company tools' settings store (Neon plus a KV
//   cache) and memberships and invitations (Better Auth's adapter).
// - embedder: bge-m3 through the AI binding, for the search tools (step 8).
//
// The notes tools, resources and prompt from steps 2 to 4 are gone: step 5
// replaces the notes with sales data in Neon.
export function createServer(deps: ToolDeps): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-20",
      version: "1.0.0",
    },
    // Advertises the Tasks (step 14) and Events (step 15) extensions in
    // server/discover. "events" beside "extensions" is for ChatGPT; the cast is
    // because the SDK's type lists only the core capabilities.
    { capabilities: { ...EVENTS_CAPABILITY, extensions: { ...TASKS_CAPABILITY.extensions, ...EVENTS_CAPABILITY.extensions } } as ServerCapabilities },
  );

  registerSalesTools(server, deps);
  // The draft order tools (step 11), kept in the user's UserState object.
  registerDraftTools(server, deps);
  // Bulk imports (step 12): the producer side of the order-imports queue.
  registerImportTools(server, deps);
  // Year-end sales reports (step 13): start, check on and approve a
  // generate_sales_report Workflow run.
  registerReportTools(server, deps);
  // The same Workflow as an MCP task (step 14): generate_sales_report, and
  // tasks/get, tasks/update and tasks/cancel. The three tools above stay as
  // the fallback for clients without the Tasks extension.
  registerReportTasks(server, deps);
  // Events (step 15): events/list, events/poll, events/subscribe and
  // events/unsubscribe, and the tools for clients without them.
  registerEventMethods(server, deps);
  registerEventTools(server, deps);
  registerPolicyTools(server, deps);
  registerCompanyTools(server, deps);
  // Plans (step 20): get_my_plan and upgrade_plan, unless this is a ChatGPT
  // listing. The plan check itself is in recoverable(), so it covers every tool.
  registerBillingTools(server, deps);
  // The MCP Apps widgets (step 9): the ui:// screens that list_orders,
  // get_sales_summary, get_sales_kpis, answer_business_question, open_order_form
  // and get_report_status name in their _meta.ui.
  registerWidgetResources(server);
  // Skills over MCP (step 10): the shared monthly-sales-review skill for
  // everyone, plus the company-playbook skill built from the caller's own
  // company's playbook. Both are picked from deps.tenant, never from input.
  registerSkills(server, deps.tenant, deps.playbooks);

  return server;
}
