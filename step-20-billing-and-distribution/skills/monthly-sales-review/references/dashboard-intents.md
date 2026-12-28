# Which screen answers which sales question

Stockroom is built around what the user asks, not menus. Pick the screen from the question, then fill it with the tool. Every figure must come from a tool result; the company is always the signed-in user's.

| The user asks something like | Call | Panels or screen |
| --- | --- | --- |
| "How did we do last quarter?" | `show_dashboard`, `period: "last_quarter"` | `kpis`, `trend`, `breakdown` by product |
| "Show me the sales forecast" | `show_dashboard` | `kpis`, `forecast` |
| "Monthly sales review for November" | this skill, `SKILL.md` | dashboard (last month) or charts, then the orders table |
| "Who are our best customers this year?" | `show_dashboard`, `period: "this_year"` | `breakdown` by customer, `kpis` |
| "Which products aren't selling?" | `show_dashboard` | `watchlist` |
| "Show me this month's orders" | `list_orders` with this month's dates | orders table |
| "My pending imports and my draft order" | `show_dashboard` | `imports`, `draft` |
| "I want to enter a new order" | `open_order_form` | order form |
| "Make the year-end report" | `generate_sales_report`, then `get_report_status` | report |
| "Sales by city for this year" | `show_dashboard`, `period: "this_year"` | `breakdown` by city, `kpis` |

## Rules

- A question with one number ("how many orders last week?") gets a short answer from one tool, not a dashboard.
- One chart by month, product or customer for a date range the periods don't cover (for example 3 March to 17 April): `get_sales_summary` with those dates.
- Pick only the panels the question needs, at most six, each once.
- The forecast is an estimate (the average of the last three full months). Say so whenever you mention it.
- Entering orders is a fixed form on purpose: clerks do it many times a day and want the same screen every time.
