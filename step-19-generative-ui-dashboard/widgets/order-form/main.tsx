import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { Field } from "../shared/components.tsx";
import { pkr } from "../shared/format.ts";
import type { CreatedOrder, OrderFormOptions } from "../shared/types.ts";
import { readCallResult, useToolResult } from "../shared/use-tool-result.ts";

// OrderForm: the screen for open_order_form. The tool sends the company's own
// customers and products; the user picks, enters quantities and presses Submit.
// Submit is the user's own confirmation: only then does the widget call
// create_order, back through the host (app.callServerTool). The server checks
// everything again (names, quantities, prices from the catalog), so the form
// can't record anything the tool itself wouldn't.

type Line = { product: string; quantity: number };
const MAX_LINES = 20; // create_order accepts at most 20 lines

function OrderForm() {
  const { app, data, toolError, connectError } = useToolResult<OrderFormOptions>("Stockroom order form");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  if (connectError) return <p className="error">This form couldn't connect to the chat. Tell the assistant the customer, products and quantities instead.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!data) return <p className="muted">Loading the form…</p>;

  const price = new Map(data.products.map((p) => [p.name, p.listPricePkr]));
  const chosen = lines.filter((l) => l.product !== "");
  const estimate = chosen.reduce((sum, l) => sum + (price.get(l.product) ?? 0) * l.quantity, 0);
  const duplicate = new Set(chosen.map((l) => l.product)).size !== chosen.length;
  const ready = customer !== "" && chosen.length > 0 && !duplicate && chosen.every((l) => Number.isInteger(l.quantity) && l.quantity >= 1 && l.quantity <= 10_000);

  function setLine(index: number, change: Partial<Line>) {
    setLines((all) => all.map((l, i) => (i === index ? { ...l, ...change } : l)));
  }

  async function submit() {
    if (!app || !ready) return;
    setBusy(true);
    setError(null);
    try {
      const result = await app.callServerTool({ name: "create_order", arguments: { customer, items: chosen } });
      const read = readCallResult<CreatedOrder>(result);
      if ("error" in read) {
        setError(read.error);
        return;
      }
      setCreated(read.data);
      // Tell the model, without a chat message, that the order now exists, so it
      // doesn't offer to record it again.
      await app.updateModelContext({
        content: [{ type: "text", text: `The user recorded order ${read.data.orderNo} for ${read.data.customer} with the order form (${pkr(read.data.totalPkr)}). Don't record it again.` }],
      }).catch(() => {});
    } catch {
      // The call may or may not have reached the server, so don't suggest pressing Submit again.
      setError("The form lost contact with the server. Before trying again, ask the assistant to list today's orders to check whether this one was recorded.");
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <main>
        <h1 className="success">Order {created.orderNo} recorded</h1>
        <p>
          {created.customer}, {created.date}
        </p>
        <table>
          <tbody>
            {created.items.map((i) => (
              <tr key={i.product}>
                <td>
                  {i.quantity} × {i.product}
                </td>
                <td className="num">{pkr(i.lineTotalPkr)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="num">
          <strong>Total {pkr(created.totalPkr)}</strong>
        </p>
        <button
          type="button"
          onClick={() => {
            setCreated(null);
            setCustomer("");
            setLines([{ product: "", quantity: 1 }]);
          }}
        >
          Record another order
        </button>
      </main>
    );
  }

  return (
    <main>
      <h1>New order</h1>
      {data.truncated && <p className="muted">Your company has a long list, so only part of it is shown here. For anything missing, ask the assistant to record the order.</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field id="customer" label="Customer">
          <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)} required>
            <option value="">Choose a customer…</option>
            {data.customers.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name} ({c.city})
              </option>
            ))}
          </select>
        </Field>
        <table>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className="num">Quantity</th>
              <th scope="col" className="num">Price</th>
              <th scope="col"><span className="muted">Remove</span></th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line, i) => (
              <tr key={i}>
                <td>
                  <select aria-label={`Product ${i + 1}`} value={line.product} onChange={(e) => setLine(i, { product: e.target.value })}>
                    <option value="">Choose a product…</option>
                    {data.products.map((p) => (
                      <option key={p.name} value={p.name}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="num">
                  <input
                    aria-label={`Quantity ${i + 1}`}
                    type="number"
                    min={1}
                    max={10000}
                    step={1}
                    value={line.quantity}
                    onChange={(e) => setLine(i, { quantity: Number(e.target.value) })}
                    style={{ width: 80 }}
                  />
                </td>
                <td className="num">{line.product ? pkr(price.get(line.product) ?? 0) : ""}</td>
                <td>
                  <button type="button" aria-label={`Remove line ${i + 1}`} onClick={() => setLines((all) => all.filter((_, j) => j !== i))} disabled={lines.length === 1}>
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {duplicate && <p className="error">Each product can appear only once. Change the quantity instead.</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="footer">
          <button type="button" onClick={() => setLines((all) => [...all, { product: "", quantity: 1 }])} disabled={lines.length >= MAX_LINES}>
            Add a product
          </button>
          <span className="muted">About {pkr(estimate)} at today's prices</span>
          <button type="submit" className="primary" disabled={!ready || busy}>
            {busy ? "Recording…" : "Submit order"}
          </button>
        </div>
      </form>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
