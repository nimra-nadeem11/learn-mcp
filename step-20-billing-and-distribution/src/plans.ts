import { z } from "zod";

// Step 20: the three plans and what each call costs (BILLING.md sections 1 and 2).
// Pure data and arithmetic: no Stripe, no database, so the tests and the widget's
// words can rely on one definition.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const planIdSchema = z.enum(PLAN_IDS);

export interface Plan {
  id: PlanId;
  name: string;
  /** The monthly price in US dollars (Stripe test mode). */
  priceUsd: number;
  /** Units the company may use in one calendar month (UTC). */
  units: number;
}

/**
 * The plans. Free's units come from FREE_PLAN_UNITS (cloudflare.config.ts: 30), so the
 * test run can give every other test company room to work; the paid plans are fixed.
 */
export function plans(freeUnits: number): Record<PlanId, Plan> {
  return {
    free: { id: "free", name: "Free", priceUsd: 0, units: freeUnits },
    pro: { id: "pro", name: "Pro", priceUsd: 19, units: 2_000 },
    team: { id: "team", name: "Team", priceUsd: 49, units: 10_000 },
  };
}

/** Higher is more. A job started on a plan stops if the company's plan is now lower. */
export const PLAN_RANK: Record<PlanId, number> = { free: 0, pro: 1, team: 2 };

/** A call that would use this share of the monthly units or more asks first. */
export const CONFIRM_SHARE = 0.1;

/** Tools that cost nothing, so a company at its limit can still see its plan and upgrade. */
const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);
/** Tools that also embed the question with Workers AI. */
const SEARCH_TOOLS = new Set(["search_sales_policy", "find_products"]);
/** Rows of a bulk import per unit: one queue message and one transaction each. */
export const ROWS_PER_UNIT = 50;

/** Months from YYYY-MM to YYYY-MM, both included (at least 1). */
export function monthsBetween(from: string, to: string): number {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  if (!fy || !fm || !ty || !tm) return 1;
  return Math.max(1, (ty - fy) * 12 + (tm - fm) + 1);
}

/** Data rows in a CSV (the header line and empty lines don't count). */
function csvRows(csv: string): number {
  return Math.max(0, csv.split(/\r?\n/).filter((line) => line.trim() !== "").length - 1);
}

/**
 * The units one call costs, from the tool and its arguments. Arguments the tool
 * would reject count as 1: the tool's own schema check refuses them anyway.
 */
export function unitsFor(tool: string, args: Record<string, unknown>): number {
  if (FREE_TOOLS.has(tool)) return 0;
  if (SEARCH_TOOLS.has(tool)) return 2;
  if (tool === "start_sales_report") return 12;
  if (tool === "generate_sales_report" && typeof args.fromMonth === "string" && typeof args.toMonth === "string") {
    return monthsBetween(args.fromMonth, args.toMonth);
  }
  if (tool === "bulk_import_orders" && typeof args.csv === "string") {
    return Math.max(1, Math.ceil(csvRows(args.csv) / ROWS_PER_UNIT));
  }
  return 1;
}

/** The usage month, as YYYY-MM in UTC. */
export function monthOf(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** When the month's units start again: the 1st of next month, 00:00 UTC. */
export function resetsAt(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

/** What a company's plan is right now, as the server stores it. */
export const companyPlanSchema = z.object({
  plan: planIdSchema,
  /** Stripe's subscription status, or "none" for a company that never paid. */
  status: z.string().max(40),
});
export type CompanyPlan = z.infer<typeof companyPlanSchema>;

export const FREE_PLAN: CompanyPlan = { plan: "free", status: "none" };
