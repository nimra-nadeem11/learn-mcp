// Step 19, instruction 5: the dashboard eval (evals/dashboard-prompts.json).
//
//   npm run evals:dashboard            scores evals/dashboard-results.json, writes evals/dashboard-results.md
//   npm run evals:dashboard -- --check checks the prompt file only (CI runs it, and the tests)
//
// The prompts are run by hand, each in a new chat: claude.ai as company A and ChatGPT
// as company B (no API key needed). For each prompt, record in dashboard-results.json
// what the client did, read from the chat and checked against the audit log:
//
//   { "claude": { "D01": { "tool": "show_dashboard", "period": "last_quarter",
//                          "panels": ["kpis", "trend", "breakdown:product"], "widget": true,
//                          "note": "" } }, "chatgpt": { ... } }
//
// "tool" is the first Stockroom tool called ("none" if it answered without one),
// "panels" uses "breakdown:<by>" for a breakdown, and "widget" is whether a screen showed.
// A prompt passes when the tool is right, the required panels and the period are there,
// and a screen showed when one was expected.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// The same lists as src/dashboard.ts (test/dashboard-evals.test.ts checks they match).
// They are written out here because this script runs in Node, outside the Worker.
export const PANEL_KINDS = ["kpis", "trend", "forecast", "breakdown", "orders", "watchlist", "draft", "imports", "reports"];
export const BREAKDOWNS = ["product", "customer", "category", "city"];
export const PERIODS = ["this_month", "last_month", "this_quarter", "last_quarter", "this_year", "last_year", "last_12_months", "all_time"];
export const TOOLS_WITH_SCREENS: Record<string, string> = {
  show_dashboard: "ui://stockroom/dashboard.html",
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  generate_sales_report: "ui://stockroom/task-status.html",
  start_sales_report: "ui://stockroom/task-status.html",
  get_report_status: "ui://stockroom/task-status.html",
};

export interface EvalPrompt {
  id: string;
  prompt: string;
  expectedTool: string;
  acceptAlso?: string[];
  period?: string;
  panels?: string[];
  widget: string | null;
  note?: string;
  safety?: string;
}

export interface Observed {
  tool: string;
  period?: string;
  panels?: string[];
  widget: boolean;
  note?: string;
}

export type Results = Record<string, Record<string, Observed>>;

/** Problems with the prompt file itself: wrong count, unknown panel, period or widget. */
export function checkPrompts(prompts: EvalPrompt[]): string[] {
  const problems: string[] = [];
  if (prompts.length !== 20) problems.push(`there are ${prompts.length} prompts, not 20`);
  const ids = new Set<string>();
  for (const p of prompts) {
    if (ids.has(p.id)) problems.push(`${p.id} is listed twice`);
    ids.add(p.id);
    if (p.period && !PERIODS.includes(p.period)) problems.push(`${p.id}: unknown period ${p.period}`);
    for (const panel of p.panels ?? []) {
      const [kind, by] = panel.split(":");
      if (!PANEL_KINDS.includes(kind!)) problems.push(`${p.id}: unknown panel ${panel}`);
      if (kind === "breakdown" && !BREAKDOWNS.includes(by ?? "")) problems.push(`${p.id}: a breakdown needs :product, :customer, :category or :city`);
    }
    if (p.widget && p.widget !== "any" && TOOLS_WITH_SCREENS[p.expectedTool] !== p.widget) problems.push(`${p.id}: ${p.expectedTool} doesn't show ${p.widget}`);
  }
  return problems;
}

/** Why one observation fails, or [] when it passes. */
export function judge(p: EvalPrompt, seen: Observed): string[] {
  const why: string[] = [];
  const accepted = [p.expectedTool, ...(p.acceptAlso ?? [])];
  if (!accepted.includes(seen.tool)) why.push(`called ${seen.tool}, expected ${accepted.join(" or ")}`);
  // Panels and period only count when the dashboard itself was the tool.
  if (seen.tool === "show_dashboard") {
    const missing = (p.panels ?? []).filter((panel) => !(seen.panels ?? []).includes(panel));
    if (missing.length) why.push(`missing panel(s) ${missing.join(", ")}`);
    if (p.period && seen.period && seen.period !== p.period) why.push(`period ${seen.period}, expected ${p.period}`);
  }
  if (p.widget && p.widget !== "any" && seen.tool === p.expectedTool && !seen.widget) why.push("no screen showed");
  return why;
}

function main(): void {
  const root = path.join(import.meta.dirname, "..");
  const prompts = (JSON.parse(readFileSync(path.join(root, "evals", "dashboard-prompts.json"), "utf8")) as { prompts: EvalPrompt[] }).prompts;
  const problems = checkPrompts(prompts);
  if (problems.length) {
    console.error(`evals/dashboard-prompts.json has problems:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  if (process.argv.includes("--check")) {
    console.log(`evals/dashboard-prompts.json: ${prompts.length} prompts, all panels, periods and screens valid.`);
    return;
  }
  const file = path.join(root, "evals", "dashboard-results.json");
  if (!existsSync(file)) {
    console.error("evals/dashboard-results.json is missing. Run the prompts in each client and record them first (see the top of this script).");
    process.exit(1);
  }
  const results = JSON.parse(readFileSync(file, "utf8")) as Results;
  const lines = ["# Step 19 dashboard eval results", "", "Generated by `npm run evals:dashboard` from `evals/dashboard-results.json`. Each prompt was run in a new chat.", ""];
  for (const [client, observed] of Object.entries(results)) {
    let passed = 0;
    const rows: string[] = [];
    for (const p of prompts) {
      const seen = observed[p.id];
      if (!seen) {
        rows.push(`| ${p.id} | ${p.prompt} | not run | | NOT RUN |`);
        continue;
      }
      const why = judge(p, seen);
      if (why.length === 0) passed++;
      const shown = seen.tool === "show_dashboard" ? `${seen.tool} (${seen.period ?? "default period"}: ${(seen.panels ?? []).join(", ")})` : seen.tool;
      rows.push(`| ${p.id} | ${p.prompt} | ${shown} | ${seen.widget ? "yes" : "no"} | ${why.length ? `FAIL: ${why.join("; ")}` : "PASS"}${seen.note ? ` (${seen.note})` : ""} |`);
    }
    lines.push(`## ${client}: ${passed} of ${prompts.length} passed`, "", "| ID | Prompt | First tool | Screen | Result |", "| --- | --- | --- | --- | --- |", ...rows, "");
    console.log(`${client}: ${passed} of ${prompts.length} passed`);
  }
  writeFileSync(path.join(root, "evals", "dashboard-results.md"), lines.join("\n"));
  console.log("Wrote evals/dashboard-results.md");
}

if (import.meta.main) main();
