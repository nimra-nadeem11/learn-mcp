# Step 21 design: Stockroom Inventory screens chosen from intent

Status: **approved by Nimra on 2026-12-29** ("Haan, theek hai"). The product, tables, tools and extras are in `NOTES.md`; this file is the screen design.

A stockroom worker or manager asks in plain words ("what's running low?", "order tea from Karachi Tea Traders") and the model picks the tool, and with it the screen. The model writes no HTML: it chooses from four approved widgets, and the server fills each one with live data for the signed-in user's company (book lesson 20.10, "approved parts").

## 1. Architecture

```mermaid
flowchart LR
  U[User in Claude or ChatGPT] --> M[Model]
  M -->|tool call| W[Worker /mcp<br/>token verified, role from D1]
  W -->|forTenant, RLS| N[(Neon<br/>stockroom-inventory)]
  W -->|batches| Q[[Queue: stock imports]] --> W
  W -->|start, nudge| F[[Workflow: PO approval]] --> N
  W -->|structuredContent + ui://| H[Host renders the widget]
  H -->|callServerTool| W
  H -->|updateModelContext, sendMessage| M
```

## 2. The four screens

| Widget | Shown by | What it holds | Actions inside it |
| --- | --- | --- | --- |
| `ui://stockroom/stock-table.html` | `list_products` | Products with on hand, reorder point, cost, supplier; low stock marked by text and colour | "Low stock only" filter and "Next page", both calling `list_products` again |
| `ui://stockroom/reorder-form.html` | `open_reorder_form` | Low-stock products grouped by supplier, with suggested quantities | Edit quantities; "Create draft" calls `create_purchase_order`, then tells the model with `updateModelContext` |
| `ui://stockroom/po-card.html` | `create_purchase_order`, `get_purchase_order` | One PO: supplier, lines, total, status, timeline | Submit and "Goods received" call their tools; Approve and Reject send a chat message, so the confirmation happens in chat where the manager sees it |
| `ui://stockroom/dashboard.html` | `show_inventory_dashboard` | KPI cards (products, low stock, stock value, open POs, waiting approvals) and two tables (low stock, open POs, up to 15 rows each) | Refresh |

Rules:

- **The company never comes from the input or the widget.** Every read is inside `forTenant()`; a widget calls tools through the host, and the server takes the company from the token.
- **Approval is never a button that acts by itself.** The PO card asks the model to approve (`sendMessage`), and the approval tool asks the manager to confirm. A widget can't skip the confirmation.
- **Small payloads.** At most 50 rows per page; the dashboard sends totals and at most 15 rows per table.
- **Text you didn't write is text.** Names and notes are rendered by React as text, never as HTML.
- **One component library** (`widgets/shared/`): `KpiCard`, `DataTable`, `StatusBadge` and the host's theme, light and dark.

## 3. Ten example intents

| # | The user says | Tool(s) | Screen |
| --- | --- | --- | --- |
| 1 | "What's running low?" | `list_products` (low only) | stock table |
| 2 | "Show me all our products" | `list_products` | stock table |
| 3 | "Let's reorder what's low" | `open_reorder_form` | reorder form |
| 4 | "Order 20 cartons of TEA-950 from Karachi Tea Traders" | `create_purchase_order` | PO card |
| 5 | "Send PO-3 for approval" | `submit_purchase_order` | text, then PO card on request |
| 6 | "Approve PO-3" (manager) | `approve_purchase_order` with confirmation | text |
| 7 | "The rice delivery for PO-2 arrived" | `receive_purchase_order` | text |
| 8 | "How's the stockroom today?" | `show_inventory_dashboard` | dashboard |
| 9 | "Upload this stock count" (CSV) | `import_stock_csv` with confirmation, then `get_import_status` | text |
| 10 | "Do our weekly reorder review" | skill `weekly-reorder-review` (or `get_reorder_playbook`), `list_products`, `open_reorder_form` | stock table, reorder form |

A plain question with one answer ("how many GHEE-1KG do we have?") stays a text answer from `list_products`.

## 4. Where a fixed screen is better

Approving money stays in chat with a typed confirmation, not a widget button, because the manager must see exactly which PO and total they approve. Recording one stock movement stays a plain tool call: it is one line, and a form would be slower.
