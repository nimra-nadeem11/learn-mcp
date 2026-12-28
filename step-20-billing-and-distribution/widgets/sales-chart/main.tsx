import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { BarChart } from "../shared/components.tsx";
import { asNumber, pkr } from "../shared/format.ts";
import type { SalesSummary } from "../shared/types.ts";
import { useToolResult } from "../shared/use-tool-result.ts";

// SalesChart: the screen for get_sales_summary, built from the library's BarChart.
// Months are drawn in time order as columns; products and customers as horizontal
// bars, highest revenue first, because their names are long.

const GROUP_LABEL = { month: "month", product: "product", customer: "customer" } as const;

function SalesChart() {
  const { data, toolError, connectError } = useToolResult<SalesSummary>("Stockroom sales chart");

  if (connectError) return <p className="error">This chart couldn't connect to the chat. The answer above has the same totals as text.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!data) return <p className="muted">Loading sales…</p>;

  const bars = data.rows.map((row) => ({ label: String(row[data.groupBy] ?? "—"), value: asNumber(row.revenue_pkr) }));
  const range = data.from || data.to ? `${data.from ?? "the start"} to ${data.to ?? "today"}` : "all history";

  return (
    <main>
      <h1>Sales by {GROUP_LABEL[data.groupBy]}</h1>
      <BarChart
        note={`${data.totalOrders} order(s), ${pkr(data.totalRevenuePkr)} in all, ${range}`}
        bars={bars}
        layout={data.groupBy === "month" ? "columns" : "rows"}
      />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
