import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): one self-contained
// HTML page per widget. dev, test and deploy build them first.
import orderFormHtml from "../widgets/dist/order-form.html?raw";
import ordersTableHtml from "../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../widgets/dist/sales-chart.html?raw";
import taskStatusHtml from "../widgets/dist/task-status.html?raw";

// MCP Apps (book chapter 20): a tool names a ui:// resource in its _meta, and a
// host that shows screens reads that resource and renders it in a sandboxed
// iframe next to the tool's result. A host that doesn't simply shows the result's
// text, so every tool still answers in words too.
//
// These pages hold no data, only the screen. The data reaches them from the tool
// result, which the server built for the signed-in user's company. So the same
// page is served to everyone, and caching it can't leak one company's data.

export const WIDGETS = {
  ordersTable: { uri: "ui://stockroom/orders-table.html", name: "Orders table", html: ordersTableHtml },
  salesChart: { uri: "ui://stockroom/sales-chart.html", name: "Sales chart", html: salesChartHtml },
  orderForm: { uri: "ui://stockroom/order-form.html", name: "Order form", html: orderFormHtml },
  // Step 14: a sales report's progress, then the report (generate_sales_report, get_report_status).
  taskStatus: { uri: "ui://stockroom/task-status.html", name: "Report status", html: taskStatusHtml },
} as const;

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        description: `Stockroom's ${widget.name.toLowerCase()} screen, shown with the tool's result.`,
        // No external domains: everything the page needs is inlined, so the
        // host's default block-everything policy is exactly right.
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
      }),
    );
  }
}
