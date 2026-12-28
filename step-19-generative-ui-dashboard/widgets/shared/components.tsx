import type { ReactNode } from "react";
import { pkr } from "./format.ts";
import type { ReportSummary } from "./types.ts";

// Step 19: the widget library. Five small parts every Stockroom screen is built from,
// so the single-tool widgets and the dashboard look and behave the same:
//
//   KpiCard    one number, its label, and its change from the period before
//   DataTable  rows and columns (orders, draft lines, imports, reports, watch lists)
//   BarChart   bars by month (columns) or by product, customer, category or city (rows)
//   Field      a labelled form control (the order form)
//   ReportView a finished sales report
//
// Every part takes the same optional `title` and `note`, and draws with the shared
// CSS variables in stockroom.css, which follow the host's theme (light or dark).
// Every value is rendered by React as text, never as HTML, because names come from
// the company's data, which a user (or an import file) wrote (book lesson 20.7).

interface Common {
  /** A short heading above the part. */
  title?: string;
  /** One muted line under the heading: the period, a count, a caveat. */
  note?: string;
}

function Heading({ title, note }: Common) {
  if (!title && !note) return null;
  return (
    <>
      {title && <h2>{title}</h2>}
      {note && <p className="muted">{note}</p>}
    </>
  );
}

// ---------------------------------------------------------------------------
// KpiCard

export interface KpiCardProps extends Common {
  label: string;
  /** Already formatted, such as "PKR 1,250,000" or "42". */
  value: string;
  /** Change from the period before, in percent; null when there is nothing to compare with. */
  changePct?: number | null;
}

export function KpiCard({ label, value, changePct, note }: KpiCardProps) {
  // Up or down is said in words and an arrow, never by colour alone.
  const change =
    changePct === undefined ? null : changePct === null ? (
      <span className="muted">no earlier period to compare</span>
    ) : (
      <span className={changePct >= 0 ? "success" : "error"}>
        {changePct >= 0 ? "▲ up" : "▼ down"} {Math.abs(changePct).toFixed(1)}%
      </span>
    );
  return (
    <section className="kpi" aria-label={label}>
      <div className="muted">{label}</div>
      <div className="kpi-value">{value}</div>
      {change && <div className="kpi-change">{change}</div>}
      {note && <div className="muted">{note}</div>}
    </section>
  );
}

export function KpiRow({ title, note, children }: Common & { children: ReactNode }) {
  return (
    <section>
      <Heading title={title} note={note} />
      <div className="kpi-row">{children}</div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// DataTable

export type Cell = string | number | null;

export interface Column {
  key: string;
  label: string;
  /** Right-aligned with tabular figures. */
  numeric?: boolean;
  /** Shows the number as PKR. */
  money?: boolean;
}

export interface DataTableProps extends Common {
  columns: Column[];
  rows: Record<string, Cell>[];
  /** What to say when there are no rows. */
  empty?: string;
  /** Buttons or a page number under the table. */
  footer?: ReactNode;
}

function show(cell: Cell, column: Column): string {
  if (cell === null || cell === undefined) return "—";
  if (column.money) return pkr(typeof cell === "number" ? cell : Number(cell) || 0);
  return String(cell);
}

export function DataTable({ title, note, columns, rows, empty = "Nothing to show.", footer }: DataTableProps) {
  return (
    <section>
      <Heading title={title} note={note} />
      {rows.length === 0 ? (
        <p>{empty}</p>
      ) : (
        <table>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} scope="col" className={c.numeric || c.money ? "num" : undefined}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c.key} className={c.numeric || c.money ? "num" : undefined}>
                    {show(row[c.key] ?? null, c)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {footer && <div className="footer">{footer}</div>}
    </section>
  );
}

// ---------------------------------------------------------------------------
// BarChart

export interface Bar {
  label: string;
  value: number;
  /** A forecast, not a real total: drawn hatched and labelled "estimate". */
  estimate?: boolean;
}

export interface BarChartProps extends Common {
  bars: Bar[];
  /** "columns" for months (time order), "rows" for long names, highest first. */
  layout: "columns" | "rows";
  empty?: string;
}

export function BarChart({ title, note, bars, layout, empty = "No sales in this period." }: BarChartProps) {
  return (
    <section>
      <Heading title={title} note={note} />
      {bars.length === 0 ? <p>{empty}</p> : layout === "columns" ? <Columns bars={bars} /> : <Rows bars={bars} />}
      {bars.some((b) => b.estimate) && <p className="muted">Hatched bars are estimates, not sales: the average of the last three full months.</p>}
    </section>
  );
}

/** Months: vertical columns, oldest on the left. */
function Columns({ bars }: { bars: Bar[] }) {
  const max = Math.max(...bars.map((b) => b.value), 1);
  const width = 640;
  const height = 200;
  const gap = 4;
  const barWidth = Math.max((width - gap * bars.length) / bars.length, 2);
  // Label every month when there's room, else every few, so labels never overlap.
  const every = Math.ceil(bars.length / 12);
  return (
    <svg viewBox={`0 0 ${width} ${height + 24}`} width="100%" role="img" aria-label="Revenue per month">
      <defs>
        <pattern id="sr-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="3" height="6" fill="var(--sr-accent)" />
        </pattern>
      </defs>
      {bars.map((b, i) => {
        const h = (b.value / max) * height;
        const x = i * (barWidth + gap);
        return (
          <g key={b.label}>
            <rect
              x={x}
              y={height - h}
              width={barWidth}
              height={h}
              rx={2}
              fill={b.estimate ? "url(#sr-hatch)" : "var(--sr-accent)"}
              stroke={b.estimate ? "var(--sr-accent)" : undefined}
            >
              <title>{`${b.label}: ${pkr(b.value)}${b.estimate ? " (estimate)" : ""}`}</title>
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

/** Products, customers, categories, cities: one horizontal bar each, with its amount. */
function Rows({ bars }: { bars: Bar[] }) {
  const max = Math.max(...bars.map((b) => b.value), 1);
  return (
    <table aria-label="Revenue">
      <tbody>
        {bars.map((b) => (
          <tr key={b.label}>
            <td style={{ width: "30%" }}>{b.label}</td>
            {/* A fixed share of the row: without one the table shrinks the bar's cell
                to almost nothing, and every bar looks tiny. */}
            <td style={{ width: "50%" }}>
              <div className="bar" style={{ width: `${Math.max((b.value / max) * 100, 1)}%` }} />
            </td>
            <td className="num">{pkr(b.value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------------------
// Field

export function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <p className="row">
      <label htmlFor={id}>{label}</label>
      {children}
    </p>
  );
}

// ---------------------------------------------------------------------------
// ReportView

export function ReportView({ title, note, report }: Common & { report: ReportSummary }) {
  return (
    <section>
      <Heading title={title} note={note} />
      <p>
        <strong>{report.totalOrders}</strong> order(s), <strong>{pkr(report.totalRevenuePkr)}</strong> in all.
      </p>
      <DataTable
        columns={[
          { key: "month", label: "Month" },
          { key: "orders", label: "Orders", numeric: true },
          { key: "revenuePkr", label: "Revenue", money: true },
        ]}
        rows={report.months}
      />
      <DataTable
        columns={[
          { key: "product", label: "Top products" },
          { key: "units", label: "Units", numeric: true },
          { key: "revenuePkr", label: "Revenue", money: true },
        ]}
        rows={report.topProducts.slice(0, 5)}
      />
    </section>
  );
}
