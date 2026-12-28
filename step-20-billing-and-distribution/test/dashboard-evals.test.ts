import { describe, expect, it } from "vitest";
import data from "../evals/dashboard-prompts.json";
import { BREAKDOWNS, PANEL_KINDS, PERIODS, TOOLS_WITH_SCREENS, checkPrompts, judge, type EvalPrompt } from "../scripts/score-dashboard-evals.ts";
import * as server from "../src/dashboard";
import { WIDGETS } from "../src/widgets";

// Step 19, instruction 5: the 20-prompt dashboard eval and its scorer.

const prompts = data.prompts as EvalPrompt[];

describe("the dashboard eval", () => {
  it("has 20 valid prompts", () => {
    expect(checkPrompts(prompts)).toEqual([]);
  });

  it("uses the server's own panel kinds, breakdowns, periods and screens", () => {
    expect(PANEL_KINDS).toEqual([...server.PANEL_KINDS]);
    expect(BREAKDOWNS).toEqual([...server.BREAKDOWNS]);
    expect(PERIODS).toEqual([...server.PERIODS]);
    const uris = Object.values(WIDGETS).map((w) => w.uri);
    for (const uri of Object.values(TOOLS_WITH_SCREENS)) expect(uris).toContain(uri);
  });

  it("passes the right dashboard and fails a missing panel, a wrong period or a wrong tool", () => {
    const d01 = prompts.find((p) => p.id === "D01")!;
    expect(judge(d01, { tool: "show_dashboard", period: "last_quarter", panels: ["kpis", "trend", "breakdown:product"], widget: true })).toEqual([]);
    expect(judge(d01, { tool: "show_dashboard", period: "last_quarter", panels: ["kpis"], widget: true })).toEqual(["missing panel(s) trend"]);
    expect(judge(d01, { tool: "show_dashboard", period: "last_month", panels: ["kpis", "trend"], widget: true })).toEqual(["period last_month, expected last_quarter"]);
    expect(judge(d01, { tool: "list_orders", widget: true })[0]).toMatch(/called list_orders/);
    expect(judge(d01, { tool: "show_dashboard", period: "last_quarter", panels: ["kpis", "trend"], widget: false })).toEqual(["no screen showed"]);
  });
});
