import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { PERIODS, buildPanels, dashboardOutput, draftPanel, panelSchema, resolvePeriod, type Panel } from "./dashboard";
import { forTenant } from "./router";
import type { TenantContext } from "./tenant";
import { toolError, toolFailure } from "./tool-errors";
import { quoted, withDataNotice } from "./untrusted";
import { userState } from "./user-state";
import { WIDGETS } from "./widgets";

// Step 19: show_dashboard, the intent-driven dashboard (DESIGN.md). The model picks
// approved panels and one period; the server fills them for the signed-in user's
// company and shows them together in the dashboard widget.

export const PANELS_MAX = 6;

// strictObject: a company, a user, raw HTML or a panel kind we don't know is refused
// with an error, never quietly ignored or drawn.
export const dashboardInput = z.strictObject({
  period: z
    .enum(PERIODS)
    .default("last_month")
    .describe(
      "Which period the panels cover: this_month, last_month, this_quarter, last_quarter, this_year, last_year, last_12_months or all_time. Defaults to last_month. 'Last quarter' means the last full calendar quarter. The forecast, draft, imports and reports panels ignore it.",
    ),
  panels: z
    .array(panelSchema)
    .min(1)
    .max(PANELS_MAX)
    .describe(
      `The panels to show, in order, 1 to ${PANELS_MAX}, each kind at most once (breakdown at most once per 'by'). Pick only what the question needs, for example "how did we do last quarter?" → kpis, trend, breakdown by product; "sales forecast" → kpis, forecast; "which products aren't selling?" → watchlist.`,
    ),
});

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const money = (n: number) => `${n.toLocaleString("en-US")} PKR`;

/** One panel in words: for hosts without widgets, and so the model knows what is on screen. */
function describe(panel: Panel): string {
  switch (panel.part) {
    case "kpis":
      return `${panel.title}: ${panel.cards
        .map((c) => `${c.label} ${c.money ? money(c.value) : c.value}${c.changePct === null ? "" : ` (${c.changePct >= 0 ? "+" : ""}${c.changePct}% on the period before)`}`)
        .join("; ")}`;
    case "chart":
      return `${panel.title}:\n${panel.bars.map((b) => `- ${quoted(b.label)}: ${money(b.value)}${b.estimate ? " (estimate)" : ""}`).join("\n") || "(no sales)"}`;
    case "table":
      return `${panel.title}${panel.note ? ` (${panel.note})` : ""}:\n${
        panel.rows.map((r) => `- ${panel.columns.map((c) => `${c.label}: ${typeof r[c.key] === "string" ? quoted(r[c.key] as string) : String(r[c.key] ?? "—")}`).join(", ")}`).join("\n") || "(nothing)"
      }`;
  }
}

export function registerDashboardTools(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "show_dashboard",
    {
      // Step 19 eval: claude.ai finds tools by searching their names and descriptions, and
      // "how did we do last quarter?" searched for "sales summary, business questions" and
      // never found this tool. So the title and the first sentence use the user's words.
      title: "Sales dashboard and performance overview (how a quarter, month or year went, KPIs, trend, forecast)",
      description:
        "How did we do? The sales performance overview of the user's company for a quarter, month or year: revenue, orders and average order compared with the period before, the monthly trend, a sales forecast, top products and customers, all on one interactive dashboard. " +
        "Shows several panels side by side, chosen to fit the question, for one period. Panels: kpis (revenue, orders and average order with the change from the period before), trend (revenue per month), forecast (the next 3 months, estimated), breakdown (by product, customer, category or city), orders (newest 10), watchlist (slow products, quiet customers), draft (the user's draft order), imports (the user's own imports) and reports (recent report runs). " +
        "Use it first for questions about how a period went, comparisons with the period before, forecasts, or anything that needs more than one view, such as 'how did we do last quarter?', 'show me the sales forecast', 'which products aren't selling?' or 'my draft and my imports'; don't rebuild these from several other tools. For one chart by month, product or customer use get_sales_summary; to page through orders use list_orders; to enter an order use open_order_form; for a full year-end report use generate_sales_report. Amounts are in PKR. The company is always the signed-in user's; it can't be chosen.",
      inputSchema: dashboardInput,
      outputSchema: dashboardOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.dashboard.uri } },
    },
    async ({ period: periodName, panels: requested }) => {
      // Each panel once: a repeated panel only makes the screen longer.
      const keys = requested.map((p) => (p.kind === "breakdown" ? `breakdown:${p.by}` : p.kind));
      const repeated = keys.find((k, i) => keys.indexOf(k) !== i);
      if (repeated) return toolError(`The panel ${repeated} is listed twice. List each panel once and try again.`);
      try {
        const period = resolvePeriod(periodName);
        const built = await forTenant(tenant, (tx) => buildPanels(tx, tenant, period, requested));
        // The draft lives in the user's own Durable Object, named from the verified
        // company and user (src/tenant.ts), so it is only ever the caller's draft.
        const wantsDraft = requested.some((p) => p.kind === "draft");
        const draft = wantsDraft ? await userState(tenant).viewDraft() : null;
        const panels = built.map((panel) => panel ?? draftPanel(draft));
        // For the step 19 eval: which panels and period the model chose, next to the audit
        // line of the same request. Only fixed names (enums), never names or figures.
        console.log(JSON.stringify({ event: "dashboard", requestId: tenant.requestId, orgId: tenant.orgId, period: period.name, panels: keys }));
        const result = { period: { name: period.name, label: period.label, from: period.from, to: period.to }, panels };
        const range = period.from ? ` (${period.from} to ${period.to})` : "";
        const text = withDataNotice(`Dashboard for ${period.label}${range}, shown in the dashboard widget:\n\n${panels.map(describe).join("\n\n")}`);
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("show_dashboard", tenant, error);
      }
    },
  );
}
