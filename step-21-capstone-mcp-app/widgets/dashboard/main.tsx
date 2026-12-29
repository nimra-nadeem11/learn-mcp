import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { DataTable, KpiCard, KpiRow } from "../shared/components.tsx";
import { pkr } from "../shared/format.ts";
import type { InventoryDashboard } from "../shared/types.ts";
import { useToolResult } from "../shared/use-tool-result.ts";

// Dashboard: the screen for show_inventory_dashboard. Read-only: KPI cards, the
// low-stock list and the open purchase orders, all from the one tool result.

const STATUS: Record<string, string> = { pending_approval: "Waiting for a manager", approved: "Approved", sent: "Sent" };

function Dashboard() {
  const { data, toolError, connectError } = useToolResult<InventoryDashboard>("Stockroom inventory dashboard");
  if (connectError) return <p className="error">This dashboard couldn't connect to the chat. Ask the assistant how your stock looks instead.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!data) return <p className="muted">Loading the dashboard…</p>;
  const k = data.kpis;
  return (
    <main>
      <h1>Inventory</h1>
      <KpiRow>
        <KpiCard label="Active products" value={String(k.activeProducts)} />
        <KpiCard label="Low stock" value={String(k.lowStockProducts)} note={k.outOfStockProducts ? `${k.outOfStockProducts} out of stock` : undefined} />
        <KpiCard label="Stock value" value={pkr(k.stockValuePkr)} />
        <KpiCard label="Open orders" value={String(k.openOrders)} note={pkr(k.openOrdersValuePkr)} />
        <KpiCard label="Waiting for a manager" value={String(k.waitingForApproval)} />
        <KpiCard label="Overdue deliveries" value={String(k.overdueOrders)} />
      </KpiRow>
      <div className="panel">
        <DataTable
          title="Low stock"
          note="At or below the reorder point"
          columns={[
            { key: "sku", label: "SKU" },
            { key: "name", label: "Product" },
            { key: "onHand", label: "On hand", numeric: true },
            { key: "onOrder", label: "On order", numeric: true },
            { key: "reorderPoint", label: "Reorder at", numeric: true },
            { key: "supplier", label: "Supplier" },
          ]}
          rows={data.lowStock.map((p) => ({ ...p, onOrder: p.onOrder || null }))}
          empty="Nothing is low."
        />
      </div>
      <div className="panel">
        <DataTable
          title="Open purchase orders"
          note={`Orders of ${pkr(data.approvalThresholdPkr)} or more wait for a manager`}
          columns={[
            { key: "poNumber", label: "PO" },
            { key: "supplier", label: "Supplier" },
            { key: "status", label: "Status" },
            { key: "expectedOn", label: "Expected" },
            { key: "totalPkr", label: "Total", money: true },
          ]}
          rows={data.openOrders.map((o) => ({ poNumber: o.poNumber, supplier: o.supplier, expectedOn: o.expectedOn, totalPkr: o.totalPkr, status: `${STATUS[o.status] ?? o.status}${o.overdue ? " · overdue" : ""}` }))}
          empty="No open orders."
        />
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Dashboard />
  </StrictMode>,
);
