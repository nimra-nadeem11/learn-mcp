import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { DataTable, StatusBadge } from "../shared/components.tsx";
import { pkr } from "../shared/format.ts";
import type { PoDetail } from "../shared/types.ts";
import { readCallResult, useToolResult } from "../shared/use-tool-result.ts";

// PoCard: the screen for create_purchase_order and get_purchase_order. One order:
// supplier, lines, total, status, timeline and the next step.
//
// Two buttons call a tool straight back through the host, because neither commits
// money: Submit (a draft) and Receive (a sent order). Approve, reject and cancel DO
// commit or close an order, and the server asks the user to type a word to confirm
// them. A widget can't show that confirmation, so those buttons put a message in the
// chat as the user ("Approve PO-3"), and the assistant runs the tool there, with the
// confirmation. The server still checks the role on every call.

const EVENT_WORDS: Record<string, string> = {
  created: "Created",
  submitted: "Submitted",
  auto_approved: "Approved automatically",
  approved: "Approved",
  rejected: "Rejected",
  approval_reminder: "Reminder: waiting for a manager",
  sent: "Sent",
  delivery_reminder: "Reminder: not received",
  overdue: "Overdue",
  received: "Received",
  cancelled: "Cancelled",
  expired: "Expired",
  refused: "Refused",
};

function PoCard() {
  const { app, data, toolError, connectError } = useToolResult<PoDetail>("Stockroom purchase order");
  const [po, setPo] = useState<PoDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (data) setPo(data);
  }, [data]);

  if (connectError) return <p className="error">This card couldn't connect to the chat. Ask the assistant to show the purchase order instead.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!po) return <p className="muted">Loading the purchase order…</p>;

  async function run(name: "submit_purchase_order" | "receive_purchase_order" | "get_purchase_order") {
    if (!app || !po) return;
    setBusy(true);
    setError(null);
    try {
      const read = readCallResult<PoDetail>(await app.callServerTool({ name, arguments: { poNumber: po.poNumber } }));
      if ("error" in read) {
        setError(read.error);
        return;
      }
      setPo(read.data);
      if (name !== "get_purchase_order") {
        await app
          .updateModelContext({ content: [{ type: "text", text: `The user pressed ${name === "submit_purchase_order" ? "Submit" : "Receive"} on ${read.data.poNumber} in its card. It is now ${read.data.status}. Don't do it again.` }] })
          .catch(() => {});
      }
    } catch {
      setError("The card lost contact with the server. Press Refresh, or ask the assistant to show this order, before trying again.");
    } finally {
      setBusy(false);
    }
  }

  async function ask(text: string) {
    if (!app) return;
    setError(null);
    const result = await app.sendMessage({ role: "user", content: [{ type: "text", text }] }).catch(() => ({ isError: true }));
    if (result.isError) setError(`Type it in the chat instead: "${text}".`);
  }

  return (
    <main>
      <h1>
        {po.poNumber} <StatusBadge status={po.status} overdue={po.overdue} />
      </h1>
      <p>
        <strong>{po.supplier.name}</strong>
        {po.supplier.phone ? ` · ${po.supplier.phone}` : ""}
        {po.supplier.email ? ` · ${po.supplier.email}` : ""}
      </p>
      <p className="muted">
        Lead time {po.supplier.leadTimeDays} day(s){po.supplier.paymentTerms ? ` · ${po.supplier.paymentTerms}` : ""}
        {po.expectedOn ? ` · expected ${po.expectedOn}` : ""}
      </p>
      <DataTable
        columns={[
          { key: "product", label: "Product" },
          { key: "quantity", label: "Qty", numeric: true },
          { key: "unitCost", label: "Unit cost", money: true },
          { key: "line", label: "Line", money: true },
        ]}
        rows={po.lines.map((l) => ({ product: `${l.sku} ${l.name}`, quantity: `${l.quantity} ${l.unit}`, unitCost: l.unitCostPkr, line: l.lineTotalPkr }))}
        footer={
          <>
            <strong>Total {pkr(po.totalPkr)}</strong>
            <span className="muted">{po.needsManager ? `At or above the approval threshold (${pkr(po.approvalThresholdPkr)}): a manager approves.` : `Under the approval threshold (${pkr(po.approvalThresholdPkr)}).`}</span>
          </>
        }
      />
      {po.note && <p className="muted">Note: {po.note}</p>}
      {po.closedReason && <p className="error">{po.closedReason}</p>}
      <p>
        <strong>Next:</strong> {po.nextStep}
      </p>
      <p className="row">
        {po.status === "draft" && (
          <button type="button" disabled={busy} onClick={() => void run("submit_purchase_order")}>
            Submit
          </button>
        )}
        {po.status === "pending_approval" && (
          <>
            <button type="button" onClick={() => void ask(`Approve ${po.poNumber}`)}>Ask to approve</button>
            <button type="button" onClick={() => void ask(`Reject ${po.poNumber}`)}>Ask to reject</button>
          </>
        )}
        {(po.status === "sent" || po.status === "approved") && (
          <button type="button" disabled={busy} onClick={() => void run("receive_purchase_order")}>
            Goods received
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => void run("get_purchase_order")}>
          Refresh
        </button>
      </p>
      <h2>Timeline</h2>
      <ol>
        {po.timeline.map((e, i) => (
          <li key={i}>
            {EVENT_WORDS[e.kind] ?? e.kind} <span className="muted">· {e.at.slice(0, 16).replace("T", " ")} · {e.by}</span>
            {e.note ? <div className="muted">{e.note}</div> : null}
          </li>
        ))}
      </ol>
      {error && <p className="error">{error}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PoCard />
  </StrictMode>,
);
