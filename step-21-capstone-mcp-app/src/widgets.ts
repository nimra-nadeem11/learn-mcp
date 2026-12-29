import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): one self-contained
// HTML page per widget. dev, test and deploy build them first.
import stockTableHtml from "../widgets/dist/stock-table.html?raw";
import reorderFormHtml from "../widgets/dist/reorder-form.html?raw";
import poCardHtml from "../widgets/dist/po-card.html?raw";
import dashboardHtml from "../widgets/dist/dashboard.html?raw";

// MCP Apps (book chapter 20): a tool names a ui:// resource in its _meta, and a
// host that shows screens reads that resource and renders it in a sandboxed
// iframe next to the tool's result. A host that doesn't simply shows the result's
// text, so every tool still answers in words too.
//
// These pages hold no data, only the screen. The data reaches them from the tool
// result, which the server built for the signed-in user's company. So the same
// page is served to everyone, and caching it can't leak one company's data.

export const WIDGETS = {
  stockTable: { uri: "ui://stockroom/stock-table.html", name: "Stock table", description: "A table of the company's products with on hand, on order and reorder point, low stock highlighted, with a low-stock filter and a Next page button. Shown by list_products.", html: stockTableHtml },
  reorderForm: { uri: "ui://stockroom/reorder-form.html", name: "Reorder form", description: "Low-stock products grouped by supplier, with suggested quantities the user can change, and a button per supplier that creates a draft purchase order. Shown by open_reorder_form; it creates nothing until the user presses the button.", html: reorderFormHtml },
  poCard: { uri: "ui://stockroom/po-card.html", name: "Purchase order card", description: "One purchase order: supplier, lines, total, status, timeline and the next step, with the buttons the user's role allows (submit, approve, reject, receive). Shown by create_purchase_order and get_purchase_order.", html: poCardHtml },
  dashboard: { uri: "ui://stockroom/dashboard.html", name: "Inventory dashboard", description: "KPI cards (products, low stock, stock value, open orders, waiting for approval, overdue), the low-stock list and the open purchase orders. Shown by show_inventory_dashboard for overview questions.", html: dashboardHtml },
} as const;

/**
 * The _meta that ties a tool to its widget, as registerAppTool writes it (both the
 * current key and the older one). For a tool registered with server.registerTool,
 * because it needs an option registerAppTool doesn't pass on (scopeChallenge).
 */
export function widgetMeta(uri: string): Record<string, unknown> {
  return { ui: { resourceUri: uri }, [RESOURCE_URI_META_KEY]: uri };
}

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        // Says what the screen shows and which tool shows it, so the model can tell the
        // screens apart.
        description: widget.description,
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
