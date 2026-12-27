**Live MCP URL:** `https://learn-mcp-step-09.nimra-mcp.workers.dev/mcp`

> **Note (2026-12-27):** the D1 sign-in database `learn-mcp-step-09-auth` was deleted while building step 18. The free plan allows 10 D1 databases, all 10 were in use, and step 18 needs its own sign-in database. Since then the step 09 Worker can no longer sign anyone in. Creating a new D1 database, applying `migrations/` to it and putting its id in `cloudflare.config.ts` would bring sign-in back.

> **Note (2026-12-27):** the Hyperdrive configs `learn-mcp-step-09` and `learn-mcp-step-09-dedicated-1` were also deleted while building step 18. The Cloudflare free plan allows 10 Hyperdrive configs per account, all 10 were in use, and step 18 needs two for its staging database. Since then the step 09 Worker can no longer reach Neon either. The code, tests and Neon branches are unchanged; recreating the two Hyperdrive configs (and putting their new ids in `cloudflare.config.ts`) would bring the live tools back.

# Step 09 notes: Generative UI with MCP Apps

## Setup

- Worker `learn-mcp-step-09`, D1 `learn-mcp-step-09-auth`, KV `learn-mcp-step-09-settings`, Hyperdrive `learn-mcp-step-09` and `learn-mcp-step-09-dedicated-1` (caching off), Neon branches `step-09` and `step-09-dev` in both projects.
- Widgets: `widgets/` (React), built by `npm run build:widgets` into `widgets/dist/*.html` (one self-contained page each, about 456 KB). `dev`, `test` and `deploy` build them first.
- After signing up on the live server, fill the company with sample data: `npm run db:seed:step-09 -- <org-id>`.
- **Live test account:** `distributor@example.com` (Distributor Test's company, shared tables), seeded on `step-09`: 12 customers, 15 products, 158 orders before testing.
- **Checks:** typecheck clean (Worker and widgets), `npm test` 250 of 250 (13 files, the cross-tenant suite included), `cf build` clean.

## What changed while testing live

1. **Product chart bars were tiny.** The bar's table cell had no width, so the table squeezed it. Fixed by giving the cell 50% of the row.
2. **Claude didn't show the chart for "which products sell the most".** It searched its tools and picked `answer_business_question`, whose list also had `top_products`, `best_customers` and `monthly_revenue`, then drew its own chart. Two tools answered the same question, and the one without a widget won.
   - First try: renamed `get_sales_summary`'s title to "Sales summary chart by month, product or customer" and rewrote both descriptions. Not enough.
   - Fix: `answer_business_question` now offers only the seven questions with no chart (`ASKABLE_QUESTIONS` in `src/sales.ts`); totals by month, product and customer are only in `get_sales_summary`, which still runs the same queries. After reconnecting, Claude showed our widget.
   - Lesson: the widget only appears if the model picks the tool that has it, and it picks by name and description. One question, one tool.

## Which widget each tool shows

| Tool | Widget | Calls back through the host |
| --- | --- | --- |
| `list_orders` | OrdersTable | `list_orders` (Next page, same filters) |
| `get_sales_summary` | SalesChart | none |
| `open_order_form` (new, read-only) | OrderForm | `create_order` on Submit, then `updateModelContext` |

## Prompts that should each give a different widget

1. "Show me Rehman Traders' orders from this year." → table
2. "Chart our sales by month for the last 12 months." → chart
3. "I want to enter a new order. Open the order form." → form
4. "Record an order for Rehman Traders: 2 Black Tea 950g." → no form, `create_order` directly

## Test checklist (fill in ✅ / ❌ and a note)

| Check | Claude web | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Table renders with orders after prompt 1 | ✅ 17 orders, Rehman Traders | not tested | ✅ 18 orders (SO-1159 included) |
| Next page loads page 2 inside the table | ✅ button shown | not tested | ✅ Page 2, still 159 matching |
| Chart renders after prompt 2 (columns by month) | ✅ 12 months, July highest | not tested | ✅ (dark theme) |
| "Top products" chart shows horizontal bars | ✅ after both fixes above | not tested | ✅ first try, 10 products |
| Form opens after prompt 3 with my customers and products | ✅ | not tested | ✅ |
| Submit records the order and shows its number | ✅ SO-1159, PKR 7,600 | not tested | ✅ SO-1160, PKR 9,300 |
| The assistant knows the order exists (doesn't offer to record it again) | | not tested | ✅ named SO-1160 without a tool call |
| Light theme looks right | ✅ | not tested | ✅ |
| Dark theme looks right (switch the app's theme) | | not tested | ✅ dark background, light text |
| Error: Submit with quantity 0 is blocked by the form | | not tested | |
| Error: a filter with no matches shows "No orders match." | | | |
| Error: signed in as a company with no data, the form says the lists are empty | | | |
| Prompt 4 records the order without opening a form | | | |

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude: the SalesChart widget for "Which products sell the most?" (`get_sales_summary`) |
| `claude-table.png` | Claude: the OrdersTable widget, Rehman Traders' 17 orders this year |
| `claude-form.png` | Claude: the OrderForm after Submit, order SO-1159 recorded |
| `chatgpt.png` | ChatGPT: the OrdersTable widget, Rehman Traders' 18 orders |
| `chatgpt-form.png` | ChatGPT: the OrderForm after Submit, order SO-1160 recorded |
| `chatgpt-dark-chart.png` | ChatGPT, dark theme: the SalesChart by month |

## Differences between clients

- **Choosing a connector.** With two Stockroom connectors, Claude first asked which one to use. (On the free plan only one custom connector fits, so step 8's was removed.)
- **Claude draws its own charts.** When asked to "show it as a chart", or when a tool without a widget answered, Claude drew its own chart from the data instead of showing ours.
- **Picking the tool.** Claude searches its tools before calling one and needed one tool per question (see above). ChatGPT picked `get_sales_summary` first time.
- **Extra output.** ChatGPT shows our widget and then adds its own cards, table and chart of the same data. Claude adds only a short text summary.
- **Labels.** Claude shows "Stockroom step-09 · list_orders"; ChatGPT shows "Opened List orders" with an expand button.
- **Page changes stay in the widget.** After Next page, ChatGPT's text still said "Page 1 of 16": a page the user opens in the widget isn't told to the model.
- **Height.** In ChatGPT the month chart got a scrollbar (the frame was shorter than the widget). Not seen in Claude.
- **Same data everywhere.** The order made with Claude's form (SO-1159) showed in ChatGPT, and ChatGPT's (SO-1160) in the chart totals: one server, one database.
- **Demo data.** Four seeded orders are dated after today (24 to 26 December). Both models noticed and pointed it out.

## Tenant isolation

- Widget pages hold no data, and the same page is served to every company (`test/widgets.test.ts`).
- `open_order_form` takes no input and lists only the signed-in company's customers and products; it is in the every-tool cross-tenant matrix.

## Reflection

- **What I learned:** I learned how a chart widget is created using real data returned by a tool, and how the results are displayed visually.
- **What was hard, and how I got past it:** Choosing the correct tool was confusing, but I learned to follow the rule "one question, one tool" to get the right result.
- **What I will learn next on my own:** I will learn how to create different charts, understand sales trends, and use tool results more effectively.
