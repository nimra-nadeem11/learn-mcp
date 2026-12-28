import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { BarChart, DataTable, KpiCard, KpiRow } from "../shared/components.tsx";
import { pkr } from "../shared/format.ts";
import type { Dashboard, DashboardPanel, PeriodName } from "../shared/types.ts";
import { readCallResult, useToolResult } from "../shared/use-tool-result.ts";

// Dashboard: the screen for show_dashboard. It draws the panels the model chose, each
// with one part of the widget library, in the order the server returned them. It
// draws only the three approved parts (kpis, chart, table); anything else is skipped.
//
// The period picker calls show_dashboard again through the host with the same panels
// and the new period: never a company, which the server takes from the token. Then it
// tells the model what the screen now shows (updateModelContext), so a follow-up such
// as "why did it drop?" is about the period on screen, not the one first asked for.

const PERIOD_LABELS: Record<PeriodName, string> = {
  this_month: "This month",
  last_month: "Last month",
  this_quarter: "This quarter",
  last_quarter: "Last quarter",
  this_year: "This year",
  last_year: "Last year",
  last_12_months: "Last 12 months",
  all_time: "All time",
};

function DashboardScreen() {
  const { app, data, input, toolError, connectError } = useToolResult<Dashboard>("Stockroom dashboard");
  const [shown, setShown] = useState<Dashboard | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A new answer from the model replaces whatever the user had picked.
  useEffect(() => {
    setShown(data);
    setError(null);
  }, [data]);

  async function changePeriod(period: PeriodName) {
    if (!app || !shown) return;
    setBusy(true);
    setError(null);
    try {
      // The same panels the model chose; only the period changes.
      const result = await app.callServerTool({ name: "show_dashboard", arguments: { panels: input.panels, period } });
      const read = readCallResult<Dashboard>(result);
      if ("error" in read) {
        setError(read.error);
        return;
      }
      setShown(read.data);
      const range = read.data.period.from ? ` (${read.data.period.from} to ${read.data.period.to})` : "";
      await app
        .updateModelContext({
          content: [{ type: "text", text: `The user changed the dashboard to ${read.data.period.label}${range}. Questions about "this" or "it" now mean that period. What it shows:\n${summarise(read.data)}` }],
        })
        .catch(() => {});
    } catch {
      setError("Couldn't change the period. Try again, or ask in the chat.");
    } finally {
      setBusy(false);
    }
  }

  if (connectError) return <p className="error">This dashboard couldn't connect to the chat. The answer above has the same figures as text.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!shown) return <p className="muted">Loading the dashboard…</p>;

  const range = shown.period.from ? `${shown.period.from} to ${shown.period.to}` : "all history";
  return (
    <main>
      <div className="footer" style={{ marginTop: 0, marginBottom: 10 }}>
        <div>
          <h1>Sales dashboard</h1>
          <p className="muted">
            {shown.period.label}, {range}
          </p>
        </div>
        <label className="row">
          <span className="muted">Period</span>
          <select value={shown.period.name} onChange={(e) => void changePeriod(e.target.value as PeriodName)} disabled={busy || !app}>
            {Object.entries(PERIOD_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {shown.panels.map((panel, i) => (
        <div className="panel" key={`${panel.title}-${i}`}>
          <PanelView panel={panel} />
        </div>
      ))}
    </main>
  );
}

function PanelView({ panel }: { panel: DashboardPanel }) {
  switch (panel.part) {
    case "kpis":
      return (
        <KpiRow title={panel.title}>
          {panel.cards.map((c) => (
            <KpiCard key={c.label} label={c.label} value={c.money ? pkr(c.value) : String(c.value)} changePct={c.changePct} />
          ))}
        </KpiRow>
      );
    case "chart":
      return <BarChart title={panel.title} bars={panel.bars} layout={panel.layout} />;
    case "table":
      return <DataTable title={panel.title} note={panel.note} columns={panel.columns} rows={panel.rows} empty="Nothing here yet." />;
    default:
      return null;
  }
}

/** A short text version of the screen, for the model. */
function summarise(d: Dashboard): string {
  return d.panels
    .map((p) => {
      if (p.part === "kpis") return `${p.title}: ${p.cards.map((c) => `${c.label} ${c.money ? pkr(c.value) : c.value}${c.changePct === null ? "" : ` (${c.changePct}%)`}`).join(", ")}`;
      if (p.part === "chart") return `${p.title}: ${p.bars.map((b) => `${b.label} ${pkr(b.value)}${b.estimate ? " est." : ""}`).join(", ")}`;
      return `${p.title}: ${p.rows.length} row(s)`;
    })
    .join("\n");
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DashboardScreen />
  </StrictMode>,
);
