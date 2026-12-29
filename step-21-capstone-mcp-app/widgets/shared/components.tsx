import type { ReactNode } from "react";
import { pkr } from "./format.ts";

// The widget library. Four small parts every Stockroom Inventory screen is built from,
// so the widgets look and behave the same:
//
//   KpiCard      one number and its label (a change from before is optional)
//   DataTable    rows and columns (products, order lines, open orders)
//   Field        a labelled form control
//   StatusBadge  a purchase order's status in words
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
// StatusBadge

const STATUS_WORDS: Record<string, string> = {
  draft: "Draft",
  pending_approval: "Waiting for a manager",
  approved: "Approved",
  sent: "Sent",
  received: "Received",
  rejected: "Rejected",
  cancelled: "Cancelled",
  expired: "Expired",
  refused: "Refused",
};

/** A purchase order's status in words (never colour alone). */
export function StatusBadge({ status, overdue = false }: { status: string; overdue?: boolean }) {
  const closed = ["rejected", "cancelled", "expired", "refused"].includes(status);
  return (
    <span className={`badge${closed || overdue ? " error" : status === "received" ? " success" : ""}`}>
      {STATUS_WORDS[status] ?? status}
      {overdue ? " · overdue" : ""}
    </span>
  );
}
