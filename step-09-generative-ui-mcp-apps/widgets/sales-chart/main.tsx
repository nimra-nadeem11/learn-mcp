import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { asNumber, pkr } from "../shared/format.ts";
import type { SalesSummary } from "../shared/types.ts";
import { useToolResult } from "../shared/use-tool-result.ts";

// SalesChart: the screen for get_sales_summary. A plain SVG bar chart, no chart
// library, so the page stays small. Months are drawn in time order as columns;
// products and customers as horizontal bars, highest revenue first, because
// their names are long.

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
      <p className="muted">
        {data.totalOrders} order(s), {pkr(data.totalRevenuePkr)} in all, {range}
      </p>
      {bars.length === 0 ? <p>No sales in this period.</p> : data.groupBy === "month" ? <Columns bars={bars} /> : <Rows bars={bars} />}
    </main>
  );
}

type Bar = { label: string; value: number };

/** Months: vertical columns, oldest on the left. */
function Columns({ bars }: { bars: Bar[] }) {
  const max = Math.max(...bars.map((b) => b.value), 1);
  const width = 640;
  const height = 220;
  const gap = 4;
  const barWidth = Math.max((width - gap * bars.length) / bars.length, 2);
  // Label every month when there's room, else every few, so labels never overlap.
  const every = Math.ceil(bars.length / 12);
  return (
    <svg viewBox={`0 0 ${width} ${height + 24}`} width="100%" role="img" aria-label="Revenue per month">
      {bars.map((b, i) => {
        const h = (b.value / max) * height;
        const x = i * (barWidth + gap);
        return (
          <g key={b.label}>
            <rect x={x} y={height - h} width={barWidth} height={h} rx={2} fill="var(--sr-accent)">
              <title>{`${b.label}: ${pkr(b.value)}`}</title>
            </rect>
            {i % every === 0 && (
              <text x={x + barWidth / 2} y={height + 16} textAnchor="middle" fontSize={10} fill="var(--sr-muted)">
                {b.label}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** Products and customers: one horizontal bar each, with its amount. */
function Rows({ bars }: { bars: Bar[] }) {
  const max = Math.max(...bars.map((b) => b.value), 1);
  return (
    <table aria-label="Revenue">
      <tbody>
        {bars.map((b) => (
          <tr key={b.label}>
            <td style={{ width: "30%" }}>{b.label}</td>
            {/* The bar's cell gets a fixed share of the row: without one the table
                shrinks it to almost nothing, and every bar looks tiny. */}
            <td style={{ width: "50%" }}>
              <div style={{ background: "var(--sr-accent)", height: 12, borderRadius: 3, width: `${Math.max((b.value / max) * 100, 1)}%` }} />
            </td>
            <td className="num">{pkr(b.value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
