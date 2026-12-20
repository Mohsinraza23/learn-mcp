import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./html.generated";

// The seven fixed screens (book lesson 20.10): the model picks one per request
// by calling its tool, and the tool's result fills it with data.
//
// Each tool names its screen in _meta.ui.resourceUri (src/sales/tools.ts and
// src/reports/tools.ts); the
// host reads that ui:// resource here and renders it in a sandboxed iframe.
// A client without MCP Apps ignores both and shows the tool's text answer.
export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    html: "orders-table",
    name: "Orders table",
    description: "An interactive table of the company's orders, filled by list_orders, with a button for the next page.",
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    html: "sales-chart",
    name: "Sales chart",
    description: "A bar chart of sales totals by month, product or customer, filled by get_sales_summary.",
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    html: "order-form",
    name: "Order form",
    description: "An order-entry form, filled by open_order_form, that records the order with create_order.",
  },
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    html: "task-status",
    name: "Report status",
    description: "A sales report's progress, month by month, and then the finished report, filled by get_report_status.",
  },
  kpiCards: {
    uri: "ui://stockroom/kpi-cards.html",
    html: "kpi-cards",
    name: "Key figures",
    description: "Cards with one period's revenue, orders, units and average order beside the period before, filled by get_sales_kpis.",
  },
  plan: {
    uri: "ui://stockroom/plan.html",
    html: "plan",
    name: "Plan and usage",
    description: "The company's plan and how much of each monthly limit is used, filled by get_my_plan.",
  },
  answer: {
    uri: "ui://stockroom/answer.html",
    html: "answer",
    name: "Sales answer",
    description: "One sales question's answer as figures, a chart or a table, filled by answer_business_question.",
  },
} as const;

// The widgets are the same HTML for every company and user: they hold no data
// and no IDs. Everything specific to the caller arrives later, in the tool
// results, which are resolved per request from the verified token. So a host
// may cache these resources safely, and reading one tells nobody anything.
//
// The CSP lists no outside domains: the widgets load nothing and call nothing
// on the network. All their data comes through the host, from our tools.
export function registerWidgetResources(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE, _meta: { ui: { csp: {} } } },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[widget.html] }],
      }),
    );
  }
}
