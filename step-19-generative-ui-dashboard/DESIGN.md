# Step 19 design: an intent-driven sales dashboard

Status: **approved by Nimra on 2026-12-28** ("Haan, recommended").

A manager asks in plain words ("how did we do last quarter?") and the model chooses and fills the right screen. The model doesn't write any HTML. It picks from a small library of approved widgets, and the server fills every widget with live data for the signed-in user's company (book lesson 20.10, "approved parts").

## 1. Architecture

```
user's words ──► model ──► tool call ──► server (tenant from the token, role from the database)
                  │                         │
                  │ picks a tool and        ├─ Neon (orders, sales, imports, reports) through Hyperdrive, RLS
                  │ the panels it needs     ├─ the user's Durable Object (draft order)
                  │                         └─ checks every panel against a Zod schema
                  ▼                         ▼
            host renders the widget ◄── structuredContent (only what the screen needs, totals not rows)
                  │
                  └─ widget reports filter changes back to the model (updateModelContext)
```

Two ways to reach a screen:

1. **The tools we already have**, each with its own widget: `list_orders` (table), `get_sales_summary` (chart), `open_order_form` (form), `generate_sales_report` and `get_report_status` (report). They stay as they are, so step 9 to 18 behaviour and tests don't change.
2. **One new tool, `show_dashboard`** (read-only), for questions that need more than one view. Its input is a list of 1 to 6 **panels** plus one **period**. Each panel kind is an approved type:

| Panel kind | Widget part | Data source | Who may see it |
| --- | --- | --- | --- |
| `kpis` | KPI cards (revenue, orders, average order, change from the period before) | Neon | everyone |
| `trend` | chart, by month | Neon | everyone |
| `forecast` | chart: the trend plus next months' estimate (average of the last 3 full months, labelled "estimate") | Neon | everyone |
| `breakdown` | chart, by product, customer, category or city | Neon | everyone |
| `orders` | table, newest first, 10 rows | Neon | everyone |
| `watchlist` | table: slow movers and quiet customers | Neon | everyone |
| `draft` | table: my draft order | the user's Durable Object (`org:<orgId>:user:<userId>`) | the user only (it is theirs) |
| `imports` | table: the user's own recent bulk imports and their status | Neon `imports` | the user only, like `get_import_status` |
| `reports` | table: recent report runs and their status | Neon `reports` (written by the Workflow) | everyone |

Rules:

- **The company never comes from the input.** Every panel is read inside `forTenant(tenant, …)`, which sets the company from the verified token per transaction (row-level security). The input has no company or user field, and the Zod schema is `.strict()`, so an extra field is refused.
- **Only approved panel types.** The panels list is a Zod discriminated union; an unknown kind is refused with a clear, recoverable error that names the allowed kinds (practice question 13).
- **Who may see a panel is decided on the server.** The `draft` and `imports` panels read only the caller's own draft and imports, by the verified user ID, never by anything in the input (practice question 14: the server leaves out what a caller may not see).
- **Totals, not rows.** The server totals in SQL and sends only what each panel draws (at most 12 months, 10 rows, 10 groups), so the chat stays fast (practice question 7).
- **Text you didn't write is text.** Names from the database are rendered by React as text, never as HTML (practice question 3).
- **The widget never chooses the company.** When the user changes the period inside the widget, it calls `show_dashboard` again through the host with only the new period and panels; the server still takes the company from the token (practice question 2). It then tells the model the new period with `app.updateModelContext`, so the next question ("why did it drop?") is about what's on screen (practice question 15).
- Every call is in the audit log as before (step 16), and the dashboard tool uses the same read rate limit.

## 2. The widget library (instruction 3)

`widgets/shared/components/` gets five components with the same props shape (`title`, `data`, optional `note`) and the host's theme (light and dark):

- `KpiCard` (new): a number, its label, and the change from the period before (up or down, never colour alone).
- `DataTable`: the orders table's table, made generic (columns, rows, optional next page).
- `BarChart`: the sales chart's chart, made generic, with an "estimate" style for forecast bars.
- `OrderFormFields`: the order form's fields.
- `ReportView`: the report part of the task-status widget.

The four existing widgets are rebuilt from these parts, and a fifth widget, `ui://stockroom/dashboard.html`, lays out the panels `show_dashboard` returns. Each tool's description says which screen it shows and when to choose it, so the model can pick between them.

## 3. Ten example intents

| # | The user says | Tool(s) | Panels / widget | Skill |
| --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_dashboard` | kpis, trend, breakdown by product | — |
| 2 | "Show me last quarter's sales forecast" | `show_dashboard` | kpis, forecast | — |
| 3 | "Monthly sales review for November" | `get_company_settings`, `get_sales_summary` ×3, `answer_business_question` ×2, `list_orders` | charts + table | monthly-sales-review (updated to use `show_dashboard` for the overview) |
| 4 | "Who are our best customers this year?" | `show_dashboard` | breakdown by customer, kpis | — |
| 5 | "Which products aren't selling?" | `show_dashboard` | watchlist | — |
| 6 | "Show me this month's orders" | `list_orders` | orders table | — |
| 7 | "Pending imports and my draft order" | `show_dashboard` | imports, draft | — |
| 8 | "I want to enter a new order" | `open_order_form` | order form | — |
| 9 | "Make the year-end report" | `generate_sales_report` → `get_report_status` | report | — |
| 10 | "Sales by city for 2026" | `show_dashboard` | breakdown by city, kpis | — |

A plain lookup with one answer ("how many orders last week?") stays a text answer or a single tool; the dashboard is for questions that need a view.

## 4. Where a fixed screen is better

Order entry is frequent and always the same, so it keeps its fixed form (`open_order_form`), not a generated one (practice question 11). The retrospective in `NOTES.md` will say where else this was true after the evaluation.

## 5. Tests and evaluation

- Unit and Workers-runtime tests for `show_dashboard`: each panel kind, unknown kind refused, extra fields refused, another user's draft and imports never appear, period limits, and two cross-tenant tests (company B's dashboard never shows company A's rows, totals or draft).
- `evals/dashboard-prompts.json`: 20 realistic prompts with the expected tool and widget (instruction 5), run by hand in claude.ai (company A) and ChatGPT (company B), results in `evals/dashboard-results.md`.

## 6. What doesn't change

No new Cloudflare resources and no Neon migration: every panel reads tables that already exist. The server is deployed only after Nimra approves.
