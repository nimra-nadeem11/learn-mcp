import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { pkr } from "../shared/format.ts";
import type { PoDetail, ReorderForm } from "../shared/types.ts";
import { readCallResult, useToolResult } from "../shared/use-tool-result.ts";

// ReorderForm: the screen for open_reorder_form. Low products, grouped by supplier,
// with the suggested quantity in an input. "Create draft" is the user's own choice:
// only then does the widget call create_purchase_order, back through the host. A draft
// orders nothing; the server checks every SKU, quantity and price again.

function ReorderFormView() {
  const { app, data, toolError, connectError } = useToolResult<ReorderForm>("Stockroom reorder form");
  const [qty, setQty] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [created, setCreated] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    setQty(Object.fromEntries(data.suppliers.flatMap((s) => s.items.map((i) => [i.sku, i.suggestedQty]))));
  }, [data]);

  if (connectError) return <p className="error">This form couldn't connect to the chat. Ask the assistant what to reorder instead.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!data) return <p className="muted">Loading reorder suggestions…</p>;

  async function createDraft(supplier: string, skus: string[]) {
    if (!app) return;
    const lines = skus.map((sku) => ({ sku, quantity: qty[sku] ?? 0 })).filter((l) => Number.isInteger(l.quantity) && l.quantity >= 1);
    if (lines.length === 0) return;
    setBusy(supplier);
    setError(null);
    try {
      const read = readCallResult<PoDetail>(await app.callServerTool({ name: "create_purchase_order", arguments: { supplier, lines } }));
      if ("error" in read) {
        setError(read.error);
        return;
      }
      setCreated((all) => ({ ...all, [supplier]: read.data.poNumber }));
      // Tell the model, without a chat message, that the draft exists, so it doesn't create it again.
      await app
        .updateModelContext({ content: [{ type: "text", text: `The user created draft ${read.data.poNumber} to ${supplier} (${pkr(read.data.totalPkr)}) from the reorder form. It is not submitted yet. Don't create it again.` }] })
        .catch(() => {});
    } catch {
      setError("The form lost contact with the server. Before trying again, ask the assistant to list draft purchase orders to check whether it was created.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <main>
      <h1>Reorder</h1>
      {data.suppliers.length === 0 && <p>Nothing needs reordering right now.</p>}
      {data.suppliers.map((s) => {
        const total = s.items.reduce((sum, i) => sum + (qty[i.sku] ?? 0) * i.unitCostPkr, 0);
        return (
          <section key={s.name} className="panel">
            <h2>{s.name}</h2>
            <p className="muted">Lead time {s.leadTimeDays} day(s)</p>
            <table>
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  <th scope="col" className="num">On hand / reorder at</th>
                  <th scope="col" className="num">Order</th>
                  <th scope="col" className="num">Line</th>
                </tr>
              </thead>
              <tbody>
                {s.items.map((i) => (
                  <tr key={i.sku}>
                    <td>
                      {i.sku} {i.name}
                    </td>
                    <td className="num">
                      {i.onHand} / {i.reorderPoint} {i.unit}
                    </td>
                    <td className="num">
                      <input
                        aria-label={`Quantity of ${i.sku}`}
                        type="number"
                        min={0}
                        max={100000}
                        step={1}
                        value={qty[i.sku] ?? 0}
                        disabled={Boolean(created[s.name])}
                        onChange={(e) => setQty((all) => ({ ...all, [i.sku]: Math.max(0, Math.floor(Number(e.target.value) || 0)) }))}
                      />
                    </td>
                    <td className="num">{pkr((qty[i.sku] ?? 0) * i.unitCostPkr)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="footer">
              <strong>Total {pkr(total)}</strong>
              {created[s.name] ? (
                <span className="success">Draft {created[s.name]} created: submit it in the chat.</span>
              ) : (
                <button type="button" disabled={busy !== null || total <= 0} onClick={() => void createDraft(s.name, s.items.map((i) => i.sku))}>
                  {busy === s.name ? "Creating…" : "Create draft"}
                </button>
              )}
            </div>
          </section>
        );
      })}
      {data.noSupplier.length > 0 && <p className="muted">Low, but no preferred supplier (a manager sets one first): {data.noSupplier.join(", ")}</p>}
      {data.coveredByOpenOrders.length > 0 && <p className="muted">Low, but already on open orders: {data.coveredByOpenOrders.join(", ")}</p>}
      {error && <p className="error">{error}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReorderFormView />
  </StrictMode>,
);
