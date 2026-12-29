// The shapes of the tools' structuredContent, as the widgets read them. The server's
// Zod schemas (src/inventory.ts, src/purchase-orders.ts) are the source: these mirror
// them, because widgets never import src/ (ARCHITECTURE.md, rule A7).

export interface StockRow {
  sku: string;
  name: string;
  unit: string;
  onHand: number;
  onOrder: number;
  reorderPoint: number;
  reorderQty: number;
  unitCostPkr: number;
  stockValuePkr: number;
  supplier: string | null;
  low: boolean;
}

export interface StockPage {
  products: StockRow[];
  matching: number;
  lowStockMatching: number;
  nextCursor: string | null;
}

export interface ReorderItem {
  sku: string;
  name: string;
  unit: string;
  onHand: number;
  onOrder: number;
  reorderPoint: number;
  suggestedQty: number;
  unitCostPkr: number;
}

export interface ReorderForm {
  suppliers: { name: string; leadTimeDays: number; items: ReorderItem[] }[];
  noSupplier: string[];
  coveredByOpenOrders: string[];
}

export interface PoDetail {
  poNumber: string;
  status: string;
  supplier: { name: string; email: string | null; phone: string | null; leadTimeDays: number; paymentTerms: string };
  note: string;
  lines: { sku: string; name: string; unit: string; quantity: number; unitCostPkr: number; lineTotalPkr: number }[];
  totalPkr: number;
  approvalThresholdPkr: number;
  needsManager: boolean;
  createdAt: string;
  expectedOn: string | null;
  overdue: boolean;
  closedReason: string | null;
  timeline: { kind: string; at: string; by: string; note: string }[];
  nextStep: string;
}

export interface InventoryDashboard {
  kpis: {
    activeProducts: number;
    lowStockProducts: number;
    outOfStockProducts: number;
    stockValuePkr: number;
    openOrders: number;
    openOrdersValuePkr: number;
    waitingForApproval: number;
    overdueOrders: number;
  };
  lowStock: { sku: string; name: string; onHand: number; onOrder: number; reorderPoint: number; supplier: string | null }[];
  openOrders: { poNumber: string; supplier: string; status: string; totalPkr: number; expectedOn: string | null; overdue: boolean }[];
  approvalThresholdPkr: number;
}
