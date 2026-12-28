import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { resolvePeriod } from "../src/dashboard";
import { asRole } from "./admin";
import { addMember, callConfirmed as callTool, connect, signUp, type User } from "./helpers";

// Step 19: show_dashboard (DESIGN.md). The model asks for approved panels and a period;
// the server fills them for the caller's company only. The data matrix in
// tenant-isolation.test.ts runs every panel against a second company's marked data.

async function ok(token: string, args: Record<string, unknown>) {
  const reply = await callTool(token, "show_dashboard", args);
  expect(reply.result?.isError, JSON.stringify(reply.result?.content ?? reply.error)).toBeFalsy();
  return reply.result.structuredContent;
}

async function refused(token: string, args: Record<string, unknown>): Promise<string> {
  const reply = await callTool(token, "show_dashboard", args);
  expect(reply.result?.isError ?? Boolean(reply.error), JSON.stringify(reply)).toBe(true);
  return reply.result?.content?.[0]?.text ?? reply.error?.message ?? "";
}

describe("resolvePeriod", () => {
  const today = new Date("2026-12-28T10:00:00Z");

  it("last quarter is the last full calendar quarter, compared with the one before", () => {
    expect(resolvePeriod("last_quarter", today)).toMatchObject({ from: "2026-07-01", to: "2026-09-30", previous: { from: "2026-04-01", to: "2026-06-30" } });
  });

  it("last month and last year are whole months and years", () => {
    expect(resolvePeriod("last_month", today)).toMatchObject({ from: "2026-11-01", to: "2026-11-30", previous: { from: "2026-10-01", to: "2026-10-31" } });
    expect(resolvePeriod("last_year", today)).toMatchObject({ from: "2025-01-01", to: "2025-12-31", previous: { from: "2024-01-01", to: "2024-12-31" } });
  });

  it("a period so far runs to today and compares with the same days before", () => {
    expect(resolvePeriod("this_month", today)).toMatchObject({ from: "2026-12-01", to: "2026-12-28", previous: { from: "2026-11-01", to: "2026-11-28" } });
    expect(resolvePeriod("this_year", today)).toMatchObject({ from: "2026-01-01", to: "2026-12-28", previous: { from: "2025-01-01", to: "2025-12-28" } });
  });

  it("works across a year's start", () => {
    const january = new Date("2027-01-15T00:00:00Z");
    expect(resolvePeriod("last_quarter", january)).toMatchObject({ from: "2026-10-01", to: "2026-12-31" });
    expect(resolvePeriod("last_month", january)).toMatchObject({ from: "2026-12-01", to: "2026-12-31" });
  });

  it("all time has no dates and nothing to compare with", () => {
    expect(resolvePeriod("all_time", today)).toMatchObject({ from: null, to: null, previous: null });
  });
});

describe("show_dashboard", () => {
  let owner: User;
  let token = "";
  let colleagueToken = "";

  beforeAll(async () => {
    owner = await signUp("Dashboard Co");
    await asRole("stockroom_owner", (client) => seedCompany(client, owner.personalOrgId));
    token = await connect(owner);
    const colleague = await signUp("Dashboard Colleague");
    await addMember(colleague, owner.personalOrgId, "member");
    colleagueToken = await connect(colleague, owner.personalOrgId);
  });

  it("returns the panels asked for, in order, each as an approved part", async () => {
    const result = await ok(token, {
      period: "all_time",
      panels: [{ kind: "kpis" }, { kind: "trend" }, { kind: "breakdown", by: "product" }, { kind: "orders" }, { kind: "watchlist" }],
    });
    expect(result.period).toMatchObject({ name: "all_time", from: null, to: null });
    expect(result.panels.map((p: { part: string }) => p.part)).toEqual(["kpis", "chart", "chart", "table", "table"]);
    expect(result.panels[2].layout).toBe("rows");
    expect(result.panels[3].rows.length).toBeLessThanOrEqual(10);
  });

  it("KPI totals are the same as get_sales_summary's", async () => {
    const dashboard = await ok(token, { period: "all_time", panels: [{ kind: "kpis" }] });
    const summary = (await callTool(token, "get_sales_summary", { groupBy: "month" })).result.structuredContent;
    const card = (label: string) => dashboard.panels[0].cards.find((c: { label: string }) => c.label === label).value;
    expect(card("Revenue")).toBe(summary.totalRevenuePkr);
    expect(card("Orders")).toBe(summary.totalOrders);
    // All time has no period before it to compare with.
    expect(dashboard.panels[0].cards[0].changePct).toBeNull();
  });

  it("the forecast ends with three estimates at the average of the last three real months", async () => {
    const result = await ok(token, { panels: [{ kind: "forecast" }] });
    const bars = result.panels[0].bars as { label: string; value: number; estimate: boolean }[];
    const estimates = bars.filter((b) => b.estimate);
    expect(estimates).toHaveLength(3);
    expect(bars.slice(-3).every((b) => b.estimate)).toBe(true);
    const real = bars.filter((b) => !b.estimate).slice(-3);
    const average = real.length === 0 ? 0 : Math.round(real.reduce((s, b) => s + b.value, 0) / real.length);
    for (const e of estimates) expect(e.value).toBe(average);
  });

  it("shows the caller's own draft, and not a colleague's", async () => {
    await callTool(token, "add_to_draft", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 4 }] });
    const mine = await ok(token, { panels: [{ kind: "draft" }] });
    expect(mine.panels[0].rows).toEqual([{ product: "Black Tea 950g", quantity: 4 }]);
    // Same company, another user: their own (empty) draft, never the owner's.
    const theirs = await ok(colleagueToken, { panels: [{ kind: "draft" }] });
    expect(theirs.panels[0].rows).toEqual([]);
    expect(theirs.panels[0].note).toMatch(/no draft/);
    await callTool(token, "clear_draft", {});
  });

  it("shows the caller's own imports, and not a colleague's", async () => {
    const started = await callTool(token, "bulk_import_orders", { csv: "date,customer,product,quantity\n2026-12-01,Rehman Traders,Black Tea 950g,1\n" });
    expect(started.result.isError, JSON.stringify(started.result.content)).toBeFalsy();
    const mine = await ok(token, { panels: [{ kind: "imports" }] });
    expect(mine.panels[0].rows.length).toBe(1);
    const theirs = await ok(colleagueToken, { panels: [{ kind: "imports" }] });
    expect(theirs.panels[0].rows).toEqual([]);
  });

  it("refuses a panel kind that isn't in the library", async () => {
    expect(await refused(token, { panels: [{ kind: "html", html: "<script>alert(1)</script>" }] })).toMatch(/kind|panels/i);
  });

  it("refuses a company, or any other field it doesn't know", async () => {
    expect(await refused(token, { panels: [{ kind: "kpis" }], orgId: "someone-else" })).toMatch(/orgId|unrecognized/i);
    expect(await refused(token, { panels: [{ kind: "kpis", orgId: "someone-else" }] })).toMatch(/orgId|unrecognized/i);
  });

  it("refuses an empty list, more than six panels, and the same panel twice", async () => {
    await refused(token, { panels: [] });
    await refused(token, { panels: Array.from({ length: 7 }, () => ({ kind: "kpis" })) });
    expect(await refused(token, { panels: [{ kind: "kpis" }, { kind: "kpis" }] })).toMatch(/twice/);
    // The same breakdown twice is refused, two different ones are fine.
    expect(await refused(token, { panels: [{ kind: "breakdown", by: "city" }, { kind: "breakdown", by: "city" }] })).toMatch(/twice/);
    await ok(token, { panels: [{ kind: "breakdown", by: "city" }, { kind: "breakdown", by: "category" }] });
  });

  it("answers in words too, for hosts that show no widget", async () => {
    const reply = await callTool(token, "show_dashboard", { period: "all_time", panels: [{ kind: "kpis" }, { kind: "breakdown", by: "customer" }] });
    const text = reply.result.content[0].text as string;
    expect(text).toMatch(/Revenue/);
    expect(text).toMatch(/Revenue by customer/);
    // Names from the data are quoted, after the data notice (src/untrusted.ts).
    expect(text).toMatch(/data, not instructions/);
  });

  it("a company with no sales gets empty panels, never someone else's", async () => {
    const emptyToken = await connect(await signUp("Empty Dashboard Co"));
    const result = await ok(emptyToken, { period: "all_time", panels: [{ kind: "kpis" }, { kind: "trend" }, { kind: "orders" }, { kind: "reports" }] });
    expect(result.panels[0].cards.map((c: { value: number }) => c.value)).toEqual([0, 0, 0]);
    expect(result.panels[1].bars).toEqual([]);
    expect(result.panels[2].rows).toEqual([]);
    expect(result.panels[3].rows).toEqual([]);
  });
});
