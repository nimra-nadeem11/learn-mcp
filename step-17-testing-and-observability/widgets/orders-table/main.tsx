import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { pkr } from "../shared/format.ts";
import type { OrdersPage } from "../shared/types.ts";
import { readCallResult, useToolResult } from "../shared/use-tool-result.ts";

// OrdersTable: the screen for list_orders. The host sends list_orders' result;
// "Next page" calls list_orders again FROM the widget, through the host, with the
// cursor the server returned. The filters the model chose come with the tool
// input, so the next page keeps them.

type Filters = { from?: string; to?: string; customer?: string; product?: string; limit?: number };

function OrdersTable() {
  const { app, data, input, toolError, connectError } = useToolResult<OrdersPage>("Stockroom orders");
  const [page, setPage] = useState<OrdersPage | null>(null);
  const [pageNo, setPageNo] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A new result from the model replaces whatever page the user had moved to.
  useEffect(() => {
    setPage(data);
    setPageNo(1);
    setError(null);
  }, [data]);

  async function nextPage() {
    if (!app || !page?.nextCursor) return;
    setBusy(true);
    setError(null);
    // The same filters the model chose, so the next page continues the same list.
    // The company is never one of them: the server takes it from the signed-in user.
    const { cursor: _cursor, ...filters } = input as Filters & { cursor?: string };
    try {
      const result = await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor: page.nextCursor } });
      const read = readCallResult<OrdersPage>(result);
      if ("error" in read) setError(read.error);
      else {
        setPage(read.data);
        setPageNo((n) => n + 1);
      }
    } catch {
      setError("Couldn't load the next page. Try again, or ask in the chat.");
    } finally {
      setBusy(false);
    }
  }

  if (connectError) return <p className="error">This screen couldn't connect to the chat. The answer above has the same orders as text.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!page) return <p className="muted">Loading orders…</p>;

  return (
    <main>
      <h1>Orders</h1>
      <p className="muted">
        {page.matchingOrders} matching order(s), {pkr(page.matchingTotalPkr)} in all
      </p>
      {page.orders.length === 0 ? (
        <p>No orders match.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col" className="num">Products</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {page.orders.map((o) => (
              <tr key={o.orderNo}>
                <td>{o.orderNo}</td>
                <td>{o.date}</td>
                <td>
                  {o.customer}
                  <div className="muted">{o.city}</div>
                </td>
                <td className="num">{o.products}</td>
                <td className="num">{pkr(o.totalPkr)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="footer">
        <span className="muted">Page {pageNo}</span>
        {page.nextCursor && (
          <button type="button" onClick={nextPage} disabled={busy}>
            {busy ? "Loading…" : "Next page"}
          </button>
        )}
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
