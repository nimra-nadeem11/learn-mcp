import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { DataTable } from "../shared/components.tsx";
import { pkr } from "../shared/format.ts";
import type { StockPage } from "../shared/types.ts";
import { readCallResult, useToolResult } from "../shared/use-tool-result.ts";

// StockTable: the screen for list_products. It shows the page the tool returned, and
// its buttons call list_products again (back through the host) with the same filters:
// "Low stock only" and "Next page". The server picks the company every time.

function StockTable() {
  const { app, data, input, toolError, connectError } = useToolResult<StockPage>("Stockroom stock table");
  const [page, setPage] = useState<StockPage | null>(null);
  const [lowOnly, setLowOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (data) setPage(data);
    setLowOnly(input.lowOnly === true);
  }, [data, input]);

  if (connectError) return <p className="error">This table couldn't connect to the chat. Ask the assistant to list the products instead.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!page) return <p className="muted">Loading stock…</p>;

  async function load(args: Record<string, unknown>) {
    if (!app) return;
    setBusy(true);
    setError(null);
    try {
      const read = readCallResult<StockPage>(await app.callServerTool({ name: "list_products", arguments: args }));
      if ("error" in read) setError(read.error);
      else setPage(read.data);
    } catch {
      setError("The table lost contact with the server. Ask the assistant to list the products again.");
    } finally {
      setBusy(false);
    }
  }

  const filters = { ...input, cursor: undefined };
  const rows = page.products.map((p) => ({
    sku: p.sku,
    name: p.low ? `⚠ ${p.name}` : p.name,
    onHand: `${p.onHand} ${p.unit}`,
    onOrder: p.onOrder || null,
    reorderPoint: p.reorderPoint,
    supplier: p.supplier,
    value: p.stockValuePkr,
  }));

  return (
    <main>
      <h1>Stock</h1>
      <p className="muted">
        {page.matching} product(s), {page.lowStockMatching} at or below their reorder point (marked ⚠). Stock value on this page: {pkr(page.products.reduce((s, p) => s + p.stockValuePkr, 0))}.
      </p>
      <p className="row">
        <label>
          <input
            type="checkbox"
            checked={lowOnly}
            disabled={busy}
            onChange={(e) => {
              setLowOnly(e.target.checked);
              void load({ ...filters, lowOnly: e.target.checked });
            }}
          />{" "}
          Low stock only
        </label>
      </p>
      <DataTable
        columns={[
          { key: "sku", label: "SKU" },
          { key: "name", label: "Product" },
          { key: "onHand", label: "On hand", numeric: true },
          { key: "onOrder", label: "On order", numeric: true },
          { key: "reorderPoint", label: "Reorder at", numeric: true },
          { key: "supplier", label: "Supplier" },
          { key: "value", label: "Value", money: true },
        ]}
        rows={rows}
        empty="No products match."
        footer={
          page.nextCursor ? (
            <button type="button" disabled={busy} onClick={() => void load({ ...filters, lowOnly, cursor: page.nextCursor })}>
              Next page
            </button>
          ) : (
            <span className="muted">Last page.</span>
          )
        }
      />
      {error && <p className="error">{error}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTable />
  </StrictMode>,
);
