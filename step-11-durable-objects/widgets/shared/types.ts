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
