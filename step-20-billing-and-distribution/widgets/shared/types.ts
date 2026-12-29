// The shapes of the tool results the widgets draw. They mirror the tools'
// outputSchema in src/ (orders.ts and sales.ts). They are written out here, not
// imported, because the widgets run in the browser and must not pull in Worker
// code. test/widgets.test.ts checks that the tools still return these fields.

export interface OrderSummary {
  orderNo: string;
  date: string;
  customer: string;
  city: string;
  products: number;
  totalPkr: number;
}

export interface OrdersPage {
  matchingOrders: number;
  matchingTotalPkr: number;
  orders: OrderSummary[];
  nextCursor: string | null;
}

export type Grouping = "month" | "product" | "customer";

export interface SalesSummary {
  groupBy: Grouping;
  from: string | null;
  to: string | null;
  totalOrders: number;
  totalRevenuePkr: number;
  rows: Record<string, string | number | null>[];
}

export interface OrderFormOptions {
  customers: { name: string; city: string }[];
  products: { name: string; listPricePkr: number }[];
  truncated: boolean;
}

export interface CreatedOrder {
  orderNo: string;
  date: string;
  customer: string;
  items: { product: string; quantity: number; unitPricePkr: number; lineTotalPkr: number }[];
  totalPkr: number;
}

// get_report_status (src/reports.ts reportStatusOutput), and the task result of
// generate_sales_report, which carries the same shape.
export type ReportStatusName =
  | "queued"
  | "awaiting_confirmation"
  | "building"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "failed"
  | "cancelled";

export interface ReportSummary {
  fromMonth: string;
  toMonth: string;
  totalOrders: number;
  totalRevenuePkr: number;
  months: { month: string; orders: number; revenuePkr: number }[];
  topProducts: { product: string; units: number; revenuePkr: number }[];
  topCustomers: { customer: string; orders: number; revenuePkr: number }[];
}

export interface ReportStatus {
  runId: string;
  fromMonth: string;
  toMonth: string;
  months: number;
  status: ReportStatusName;
  stage: string;
  progress: { done: number; total: number } | null;
  finished: boolean;
  problem: string | null;
  nextStep: string;
  report: ReportSummary | null;
}

// What generate_sales_report and start_sales_report return without Tasks: only the
// runId, which the widget then follows with get_report_status.
export interface StartedReport {
  runId: string;
  fromMonth: string;
  toMonth: string;
  months: number;
  needsConfirmation: boolean;
}

// Step 19: show_dashboard (src/dashboard.ts dashboardOutput).
export type PeriodName = "this_month" | "last_month" | "this_quarter" | "last_quarter" | "this_year" | "last_year" | "last_12_months" | "all_time";

export type DashboardPanel =
  | { part: "kpis"; title: string; cards: { label: string; value: number; money: boolean; changePct: number | null }[] }
  | { part: "chart"; kind: string; title: string; layout: "columns" | "rows"; bars: { label: string; value: number; estimate: boolean }[] }
  | {
      part: "table";
      kind: string;
      title: string;
      note?: string;
      columns: { key: string; label: string; numeric?: boolean; money?: boolean }[];
      rows: Record<string, string | number | null>[];
    };

export interface Dashboard {
  period: { name: PeriodName; label: string; from: string | null; to: string | null };
  panels: DashboardPanel[];
}

/** Step 20: get_my_plan's structuredContent (src/billing-tools.ts). */
export interface MyPlan {
  plan: "free" | "pro" | "team";
  planName: string;
  priceUsd: number;
  status: string;
  month: string;
  unitsUsed: number;
  unitsLimit: number;
  unitsLeft: number;
  resetsAt: string;
  upgradeUrl: string | null;
  plans: { id: "free" | "pro" | "team"; name: string; priceUsd: number; units: number }[];
}
