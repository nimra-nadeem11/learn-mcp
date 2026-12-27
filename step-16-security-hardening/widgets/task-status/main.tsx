import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { pkr } from "../shared/format.ts";
import type { ReportStatus, StartedReport } from "../shared/types.ts";
import { readCallResult, useToolResult } from "../shared/use-tool-result.ts";

// TaskStatus: the screen for a sales report, from generate_sales_report,
// start_sales_report or get_report_status. While the report is built it shows the
// Workflow's real stages (pages read out of pages to read); then the report itself.
//
// It follows the report by calling get_report_status back through the host
// (app.callServerTool), every 5 seconds, until nothing more will change for now.
// That works in every host, whether or not it supports MCP tasks. The server checks
// who is asking on every call, so the widget can only ever see the caller's own reports.

const POLL_MS = 5_000;
/** Statuses that won't change without someone acting (an answer, an approval) or ever. */
const RESTING = new Set(["awaiting_confirmation", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"]);

const LABEL: Record<ReportStatus["status"], string> = {
  queued: "Starting",
  awaiting_confirmation: "Waiting for your confirmation",
  building: "Building",
  awaiting_approval: "Ready, waiting for an admin to approve",
  published: "Published",
  refused: "Not published",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

function isStatus(value: StartedReport | ReportStatus): value is ReportStatus {
  return "status" in value;
}

function TaskStatus() {
  const { app, data, toolError, connectError } = useToolResult<StartedReport | ReportStatus>("Stockroom report status");
  const [status, setStatus] = useState<ReportStatus | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  // The tool's own result: a full status, or just a runId to follow.
  useEffect(() => {
    if (data && isStatus(data)) setStatus(data);
  }, [data]);

  const runId = status?.runId ?? data?.runId ?? null;
  const resting = status !== null && RESTING.has(status.status);

  useEffect(() => {
    if (!app || !runId || resting) return;
    let stopped = false;
    const check = async () => {
      try {
        const result = await app.callServerTool({ name: "get_report_status", arguments: { runId } });
        const read = readCallResult<ReportStatus>(result);
        if (stopped) return;
        if ("error" in read) setPollError(read.error);
        else {
          setPollError(null);
          setStatus(read.data);
        }
      } catch {
        if (!stopped) setPollError("Couldn't check the report just now. Retrying…");
      }
    };
    void check();
    const timer = setInterval(check, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [app, runId, resting]);

  if (connectError) return <p className="error">This screen couldn't connect to the chat. The answer above has the same report as text.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!runId) return <p className="muted">Starting the report…</p>;

  const period = status ? `${status.fromMonth} to ${status.toMonth}` : data ? `${data.fromMonth} to ${data.toMonth}` : "";
  const done = status?.progress?.done ?? 0;
  const total = status?.progress?.total ?? 0;
  const percent = status?.report ? 100 : total > 0 ? Math.round((done / total) * 100) : 0;

  return (
    <main>
      <h1>Sales report, {period}</h1>
      <p className="muted">
        {status ? LABEL[status.status] : "Starting"} · {status?.stage ?? "starting"}
      </p>
      {!status?.finished && status?.status !== "awaiting_approval" && (
        <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Report progress">
          <div className="progress-bar" style={{ width: `${percent}%` }} />
        </div>
      )}
      {status?.progress && !status.report && (
        <p className="muted">
          Page {done} of {total}
        </p>
      )}
      {status?.status === "awaiting_confirmation" && <p>This report covers {status.months} months. Answer in the chat to run it or cancel it.</p>}
      {status?.problem && <p className={status.status === "failed" ? "error" : ""}>{status.problem}</p>}
      {pollError && <p className="error">{pollError}</p>}
      {status?.report && <Report report={status.report} />}
    </main>
  );
}

function Report({ report }: { report: NonNullable<ReportStatus["report"]> }) {
  return (
    <>
      <p>
        <strong>{report.totalOrders}</strong> order(s), <strong>{pkr(report.totalRevenuePkr)}</strong> in all.
      </p>
      <table>
        <thead>
          <tr>
            <th>Month</th>
            <th className="num">Orders</th>
            <th className="num">Revenue</th>
          </tr>
        </thead>
        <tbody>
          {report.months.map((m) => (
            <tr key={m.month}>
              <td>{m.month}</td>
              <td className="num">{m.orders}</td>
              <td className="num">{pkr(m.revenuePkr)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table>
        <thead>
          <tr>
            <th>Top products</th>
            <th className="num">Units</th>
            <th className="num">Revenue</th>
          </tr>
        </thead>
        <tbody>
          {report.topProducts.slice(0, 5).map((p) => (
            <tr key={p.product}>
              <td>{p.product}</td>
              <td className="num">{p.units}</td>
              <td className="num">{pkr(p.revenuePkr)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
