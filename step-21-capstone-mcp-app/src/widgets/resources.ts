import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./html.generated";

// The fixed screens (book lesson 20.10): the model picks one per request by
// calling its tool, and the tool's result fills it with data.
//
// Each tool names its screen in _meta.ui.resourceUri; the host reads that
// ui:// resource here and renders it in a sandboxed iframe. A client without
// MCP Apps ignores both and shows the tool's text answer.
//
// The four screens of NOTES.md, section 5. Each is a folder under widgets/,
// built into one self-contained HTML file by npm run build:widgets.
export interface Widget {
  uri: `ui://stockroom-inventory/${string}.html`;
  // Its folder under widgets/, and its key in WIDGET_HTML.
  html: string;
  name: string;
  description: string;
}
export const WIDGETS = {
  stockTable: {
    uri: "ui://stockroom-inventory/stock-table.html",
    html: "stock-table",
    name: "Stock table",
    description: "Stock on hand per product, with reorder points, a meter and a button for the next page.",
  },
  kpiDashboard: {
    uri: "ui://stockroom-inventory/kpi-dashboard.html",
    html: "kpi-dashboard",
    name: "Inventory dashboard",
    description: "The stockroom's key figures and the emptiest low-stock items.",
  },
  reorderForm: {
    uri: "ui://stockroom-inventory/reorder-form.html",
    html: "reorder-form",
    name: "Reorder form",
    description: "Low-stock items with suggested quantities, to add to the purchase-order draft and submit.",
  },
  poCard: {
    uri: "ui://stockroom-inventory/po-card.html",
    html: "po-card",
    name: "Purchase order card",
    description: "One purchase order or the caller's draft: lines, total, status timeline and reminders.",
  },
} as const satisfies Record<string, Widget>;

// The widgets are the same HTML for every company and user: they hold no data
// and no IDs. Everything specific to the caller arrives later, in the tool
// results, which are resolved per request from the verified token. So a host
// may cache these resources safely, and reading one tells nobody anything.
//
// The CSP lists no outside domains: the widgets load nothing and call nothing
// on the network. All their data comes through the host, from our tools.
export function registerWidgetResources(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    const html = WIDGET_HTML[widget.html];
    if (html === undefined) throw new Error(`Widget ${widget.html} was not built: run npm run build:widgets.`);
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE, _meta: { ui: { csp: {} } } },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: html }],
      }),
    );
  }
}
