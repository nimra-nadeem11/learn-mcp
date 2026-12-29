import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): one self-contained
// HTML page per widget. dev, test and deploy build them first.
import dashboardHtml from "../widgets/dist/dashboard.html?raw";
import orderFormHtml from "../widgets/dist/order-form.html?raw";
import ordersTableHtml from "../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../widgets/dist/sales-chart.html?raw";
import taskStatusHtml from "../widgets/dist/task-status.html?raw";
import myPlanHtml from "../widgets/dist/my-plan.html?raw";

// MCP Apps (book chapter 20): a tool names a ui:// resource in its _meta, and a
// host that shows screens reads that resource and renders it in a sandboxed
// iframe next to the tool's result. A host that doesn't simply shows the result's
// text, so every tool still answers in words too.
//
// These pages hold no data, only the screen. The data reaches them from the tool
// result, which the server built for the signed-in user's company. So the same
// page is served to everyone, and caching it can't leak one company's data.

export const WIDGETS = {
  ordersTable: { uri: "ui://stockroom/orders-table.html", name: "Orders table", description: "A table of individual orders, newest first, with a Next page button. Shown by list_orders: use it to see, find or check orders, not for totals.", html: ordersTableHtml },
  salesChart: { uri: "ui://stockroom/sales-chart.html", name: "Sales chart", description: "One bar chart of sales totals by month, product or customer, with the period's order count and revenue. Shown by get_sales_summary: use it for one total or trend.", html: salesChartHtml },
  orderForm: { uri: "ui://stockroom/order-form.html", name: "Order form", description: "A form where the user picks a customer and products and submits the order themselves. Shown by open_order_form: use it to enter an order; it records nothing until Submit.", html: orderFormHtml },
  // Step 14: a sales report's progress, then the report (generate_sales_report, get_report_status).
  taskStatus: { uri: "ui://stockroom/task-status.html", name: "Report status", description: "A sales report's progress while the Workflow builds it, then the report (months and top products). Shown by generate_sales_report, start_sales_report and get_report_status.", html: taskStatusHtml },
  // Step 19: several approved panels for one period, chosen by the model (show_dashboard).
  dashboard: { uri: "ui://stockroom/dashboard.html", name: "Sales dashboard", description: "Several panels for one period, side by side: KPI cards, charts (trend, forecast, breakdown) and tables (orders, watch list, draft, imports, reports), with a period picker. Shown by show_dashboard: use it for overview questions that need more than one view.", html: dashboardHtml },
  // Step 20: the company's plan and usage, with a link to the billing page outside the chat (get_my_plan).
  myPlan: { uri: "ui://stockroom/my-plan.html", name: "My plan", description: "The company's Stockroom plan, units used and left this month, and the plans on offer, with a button that opens the billing page outside the chat. Shown by get_my_plan. It never takes payment.", html: myPlanHtml },
} as const;

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        // Step 19: says what the screen shows and which tool shows it, so the model can
        // tell the screens apart.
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
