import { z } from "zod";
import type { Tx } from "./db";
import { answerBusinessQuestion, salesSummary, type Row } from "./sales";

// Step 19: the data behind show_dashboard (DESIGN.md). The model asks for a list of
// approved PANELS and one PERIOD; this file turns each panel into the small, totalled
// shape its widget part draws. The model never sends SQL, HTML or a company: every
// panel kind is in the Zod union below, and every query runs inside forTenant() with
// the company from the verified token (org_id is always $1, and row-level security
// checks it again).

// ------------------------------------------------------------------- the input

/** The approved panel kinds, one per widget part in widgets/dashboard. */
export const PANEL_KINDS = ["kpis", "trend", "forecast", "breakdown", "orders", "watchlist", "draft", "imports", "reports"] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];

export const BREAKDOWNS = ["product", "customer", "category", "city"] as const;

export const PERIODS = ["this_month", "last_month", "this_quarter", "last_quarter", "this_year", "last_year", "last_12_months", "all_time"] as const;
export type PeriodName = (typeof PERIODS)[number];

/** Each panel is one object; `by` only exists on breakdown, so a model can't mix them up. */
export const panelSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("kpis").describe("KPI cards: revenue, orders, average order, each with its change from the period before.") }),
  z.strictObject({ kind: z.literal("trend").describe("Revenue per month across the period, as columns.") }),
  z.strictObject({ kind: z.literal("forecast").describe("The last 6 full months plus an estimate for the next 3 months (the average of the last 3 full months), hatched and labelled as an estimate.") }),
  z.strictObject({
    kind: z.literal("breakdown").describe("Revenue in the period split by product, customer, category or city, highest first (top 10)."),
    by: z.enum(BREAKDOWNS).describe("What to split revenue by."),
  }),
  z.strictObject({ kind: z.literal("orders").describe("The 10 newest orders in the period, as a table.") }),
  z.strictObject({ kind: z.literal("watchlist").describe("Slow-moving products in the period and customers who have gone quiet.") }),
  z.strictObject({ kind: z.literal("draft").describe("The user's own draft order, not yet submitted.") }),
  z.strictObject({ kind: z.literal("imports").describe("The user's own 5 most recent bulk imports and their status.") }),
  z.strictObject({ kind: z.literal("reports").describe("The company's 5 most recent sales report runs and their status.") }),
]);
export type PanelRequest = z.infer<typeof panelSchema>;

// ---------------------------------------------------------------- the period

export interface Period {
  name: PeriodName;
  label: string;
  /** First and last day, YYYY-MM-DD; null for all time. */
  from: string | null;
  to: string | null;
  /** The period just before, of the same length, for the KPI change; null for all time. */
  previous: { from: string; to: string } | null;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
/** A UTC date from a year and a zero-based month; day 0 is the last day of the month before. */
const utc = (y: number, m: number, d = 1) => new Date(Date.UTC(y, m, d));

/** Works out a named period's dates from today, in UTC. */
export function resolvePeriod(name: PeriodName, today: Date = new Date()): Period {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const q = Math.floor(m / 3) * 3;
  const span = (from: Date, to: Date, prevFrom: Date, prevTo: Date, label: string): Period => ({
    name,
    label,
    from: iso(from),
    to: iso(to),
    previous: { from: iso(prevFrom), to: iso(prevTo) },
  });
  switch (name) {
    case "this_month":
      return span(utc(y, m), today, utc(y, m - 1), utc(y, m - 1, today.getUTCDate()), "this month so far");
    case "last_month":
      return span(utc(y, m - 1), utc(y, m, 0), utc(y, m - 2), utc(y, m - 1, 0), "last month");
    case "this_quarter":
      return span(utc(y, q), today, utc(y, q - 3), utc(y, q - 3 + m - q, today.getUTCDate()), "this quarter so far");
    case "last_quarter":
      return span(utc(y, q - 3), utc(y, q, 0), utc(y, q - 6), utc(y, q - 3, 0), "last quarter");
    case "this_year":
      return span(utc(y, 0), today, utc(y - 1, 0), utc(y - 1, m, today.getUTCDate()), "this year so far");
    case "last_year":
      return span(utc(y - 1, 0), utc(y - 1, 11, 31), utc(y - 2, 0), utc(y - 2, 11, 31), "last year");
    case "last_12_months":
      return span(utc(y, m - 11), today, utc(y, m - 23), utc(y, m - 11, 0), "the last 12 months");
    case "all_time":
      return { name, label: "all time", from: null, to: null, previous: null };
  }
}

// --------------------------------------------------------------- the output

// Nullable values are written as described branches (as in src/sales.ts), so the JSON
// Schema says anyOf rather than a list of types, which some clients refuse.
const nullableNumber = z.union([z.number().describe("A number"), z.null().describe("Nothing to compare with")]);
const nullableDate = z.union([z.string().describe("A date, YYYY-MM-DD"), z.null().describe("Not limited")]);
const cell = z.union([z.string().describe("Text, or a date as YYYY-MM-DD"), z.number().describe("A number"), z.null().describe("No value")]);
const row = z.object({}).catchall(cell);
const column = z.object({ key: z.string(), label: z.string(), numeric: z.boolean().optional(), money: z.boolean().optional() });

/** What the widget draws, panel by panel. Each part matches one component in widgets/shared/components.tsx. */
export const panelOutput = z.discriminatedUnion("part", [
  z.object({
    part: z.literal("kpis"),
    title: z.string(),
    cards: z.array(z.object({ label: z.string(), value: z.number(), money: z.boolean(), changePct: nullableNumber })),
  }),
  z.object({
    part: z.literal("chart"),
    kind: z.enum(PANEL_KINDS),
    title: z.string(),
    layout: z.enum(["columns", "rows"]),
    bars: z.array(z.object({ label: z.string(), value: z.number(), estimate: z.boolean() })),
  }),
  z.object({ part: z.literal("table"), kind: z.enum(PANEL_KINDS), title: z.string(), note: z.string().optional(), columns: z.array(column), rows: z.array(row) }),
]);
export type Panel = z.infer<typeof panelOutput>;

export const dashboardOutput = z.object({
  period: z.object({
    name: z.enum(PERIODS),
    label: z.string(),
    from: nullableDate,
    to: nullableDate,
  }),
  panels: z.array(panelOutput).describe("One entry per requested panel, in the order asked."),
});
export type Dashboard = z.infer<typeof dashboardOutput>;

// ---------------------------------------------------------------- the panels

const num = (v: unknown) => (typeof v === "number" ? v : Number(v ?? 0) || 0);
const pct = (now: number, before: number) => (before === 0 ? null : Math.round(((now - before) / before) * 1000) / 10);
const TOP = 10;

async function totals(tx: Tx, orgId: string, from: string | null, to: string | null) {
  const s = await salesSummary(tx, orgId, "month", { from, to, limit: 1 });
  return { orders: s.totalOrders, revenue: s.totalRevenuePkr };
}

async function kpis(tx: Tx, orgId: string, p: Period): Promise<Panel> {
  const now = await totals(tx, orgId, p.from, p.to);
  const before = p.previous ? await totals(tx, orgId, p.previous.from, p.previous.to) : null;
  const avg = (t: { orders: number; revenue: number }) => (t.orders === 0 ? 0 : Math.round(t.revenue / t.orders));
  const change = (a: number, b: number | undefined) => (b === undefined ? null : pct(a, b));
  return {
    part: "kpis",
    title: `Key numbers, ${p.label}`,
    cards: [
      { label: "Revenue", value: now.revenue, money: true, changePct: change(now.revenue, before?.revenue) },
      { label: "Orders", value: now.orders, money: false, changePct: change(now.orders, before?.orders) },
      { label: "Average order", value: avg(now), money: true, changePct: before ? change(avg(now), avg(before)) : null },
    ],
  };
}

async function monthBars(tx: Tx, orgId: string, from: string | null, to: string | null) {
  const s = await salesSummary(tx, orgId, "month", { from, to, limit: 36 });
  return s.rows.map((r) => ({ label: String(r.month), value: num(r.revenue_pkr), estimate: false }));
}

/** The next month after YYYY-MM. */
function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return iso(utc(y, m)).slice(0, 7);
}

/** The last 6 full months, then 3 months at the average of the last 3 full months. */
export async function forecastBars(tx: Tx, orgId: string, today: Date = new Date()) {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const real = await monthBars(tx, orgId, iso(utc(y, m - 6)), iso(utc(y, m, 0)));
  const lastThree = real.slice(-3);
  const average = lastThree.length === 0 ? 0 : Math.round(lastThree.reduce((s, b) => s + b.value, 0) / lastThree.length);
  let month = iso(utc(y, m - 1)).slice(0, 7);
  const estimates = [];
  for (let i = 0; i < 3; i++) {
    month = nextMonth(month);
    estimates.push({ label: month, value: average, estimate: true });
  }
  return [...real, ...estimates];
}

const BREAKDOWN_QUERY = { product: "top_products", customer: "best_customers", category: "revenue_by_category", city: "revenue_by_city" } as const;

async function breakdown(tx: Tx, orgId: string, p: Period, by: (typeof BREAKDOWNS)[number]): Promise<Panel> {
  const answer = await answerBusinessQuestion(tx, orgId, BREAKDOWN_QUERY[by], { from: p.from, to: p.to, limit: TOP });
  return {
    part: "chart",
    kind: "breakdown",
    title: `Revenue by ${by}, ${p.label}`,
    layout: "rows",
    bars: answer.rows.map((r: Row) => ({ label: String(r[by] ?? "—"), value: num(r.revenue_pkr), estimate: false })),
  };
}

async function orders(tx: Tx, orgId: string, p: Period): Promise<Panel> {
  const result = await tx.query(
    `SELECT o.order_no AS "orderNo", to_char(o.order_date, 'YYYY-MM-DD') AS date, c.name AS customer,
            sum(i.unit_price * i.quantity)::numeric(14,2) AS "totalPkr"
     FROM orders o
     JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE o.org_id = $1 AND ($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)
     GROUP BY o.order_id, o.order_no, o.order_date, c.name
     ORDER BY o.order_date DESC, o.order_id DESC LIMIT ${TOP}`,
    [orgId, p.from, p.to],
  );
  return {
    part: "table",
    kind: "orders",
    title: `Newest orders, ${p.label}`,
    note: "The 10 newest. Ask for the orders table to page through all of them.",
    columns: [
      { key: "orderNo", label: "Order" },
      { key: "date", label: "Date" },
      { key: "customer", label: "Customer" },
      { key: "totalPkr", label: "Total", money: true },
    ],
    rows: result.rows.map((r) => ({ orderNo: String(r.orderNo), date: String(r.date), customer: String(r.customer), totalPkr: num(r.totalPkr) })),
  };
}

async function watchlist(tx: Tx, orgId: string, p: Period): Promise<Panel> {
  const slow = await answerBusinessQuestion(tx, orgId, "slow_moving_products", { from: p.from, to: p.to, limit: 5 });
  const quiet = await answerBusinessQuestion(tx, orgId, "inactive_customers", { from: null, to: null, limit: 5 });
  return {
    part: "table",
    kind: "watchlist",
    title: `Watch list, ${p.label}`,
    note: "Slowest products in the period, and the customers longest since their last order.",
    columns: [
      { key: "what", label: "Watch" },
      { key: "name", label: "Name" },
      { key: "detail", label: "Detail" },
    ],
    rows: [
      ...slow.rows.map((r) => ({ what: "Slow product", name: String(r.product), detail: `${num(r.units_sold)} unit(s) sold` })),
      ...quiet.rows.map((r) => ({ what: "Quiet customer", name: String(r.customer), detail: `last order ${String(r.last_order)} (${num(r.days_since)} days)` })),
    ],
  };
}

/** The caller's own imports only: started_by is the verified user, never an input. */
async function imports(tx: Tx, orgId: string, userId: string): Promise<Panel> {
  const result = await tx.query(
    `SELECT to_char(created_at, 'YYYY-MM-DD HH24:MI') AS started, status, total_rows AS rows,
            (SELECT count(*)::int FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.saved) AS saved
     FROM imports i
     WHERE i.org_id = $1 AND i.started_by = $2
     ORDER BY created_at DESC LIMIT 5`,
    [orgId, userId],
  );
  return {
    part: "table",
    kind: "imports",
    title: "My recent imports",
    columns: [
      { key: "started", label: "Started (UTC)" },
      { key: "status", label: "Status" },
      { key: "rows", label: "Rows", numeric: true },
      { key: "saved", label: "Saved", numeric: true },
    ],
    rows: result.rows.map((r) => ({ started: String(r.started), status: String(r.status), rows: num(r.rows), saved: num(r.saved) })),
  };
}

async function reports(tx: Tx, orgId: string): Promise<Panel> {
  const result = await tx.query(
    `SELECT to_char(created_at, 'YYYY-MM-DD') AS started,
            COALESCE(to_char(from_month, 'YYYY-MM') || ' to ' || to_char(to_month, 'YYYY-MM'), year::text) AS period,
            status, stage
     FROM reports WHERE org_id = $1
     ORDER BY created_at DESC LIMIT 5`,
    [orgId],
  );
  return {
    part: "table",
    kind: "reports",
    title: "Recent sales reports",
    columns: [
      { key: "started", label: "Started" },
      { key: "period", label: "Covers" },
      { key: "status", label: "Status" },
      { key: "stage", label: "Stage" },
    ],
    rows: result.rows.map((r) => ({ started: String(r.started), period: String(r.period), status: String(r.status), stage: String(r.stage) })),
  };
}

/** The draft comes from the user's Durable Object, not Neon, so the tool reads it and passes it in. */
export interface DraftForPanel {
  customer: string | null;
  items: { product: string; quantity: number }[];
}

export function draftPanel(draft: DraftForPanel | null): Panel {
  return {
    part: "table",
    kind: "draft",
    title: "My draft order",
    note: draft ? `Customer: ${draft.customer ?? "not chosen yet"}. Nothing is recorded until you submit it.` : "You have no draft order.",
    columns: [
      { key: "product", label: "Product" },
      { key: "quantity", label: "Quantity", numeric: true },
    ],
    rows: draft ? draft.items.map((i) => ({ product: i.product, quantity: i.quantity })) : [],
  };
}

/**
 * Builds every Neon panel in one transaction (the caller runs this inside forTenant).
 * The draft panel is filled in by the tool from the Durable Object, so here it is null.
 */
export async function buildPanels(tx: Tx, who: { orgId: string; userId: string }, period: Period, requests: PanelRequest[], today: Date = new Date()): Promise<(Panel | null)[]> {
  const out: (Panel | null)[] = [];
  for (const request of requests) {
    switch (request.kind) {
      case "kpis":
        out.push(await kpis(tx, who.orgId, period));
        break;
      case "trend":
        out.push({ part: "chart", kind: "trend", title: `Revenue per month, ${period.label}`, layout: "columns", bars: await monthBars(tx, who.orgId, period.from, period.to) });
        break;
      case "forecast":
        out.push({ part: "chart", kind: "forecast", title: "Revenue per month, with a 3-month estimate", layout: "columns", bars: await forecastBars(tx, who.orgId, today) });
        break;
      case "breakdown":
        out.push(await breakdown(tx, who.orgId, period, request.by));
        break;
      case "orders":
        out.push(await orders(tx, who.orgId, period));
        break;
      case "watchlist":
        out.push(await watchlist(tx, who.orgId, period));
        break;
      case "imports":
        out.push(await imports(tx, who.orgId, who.userId));
        break;
      case "reports":
        out.push(await reports(tx, who.orgId));
        break;
      case "draft":
        out.push(null);
        break;
    }
  }
  return out;
}
