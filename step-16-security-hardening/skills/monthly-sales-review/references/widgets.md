# Widgets in a monthly sales review

The Stockroom connector shows some results as interactive widgets (MCP Apps). The text of every tool result carries the same figures, so a review works without widgets too.

| Tool | Widget | What it shows | Use it for |
| --- | --- | --- | --- |
| `get_sales_summary` with `groupBy: "month"` | Sales chart | Bars per month, oldest first, with total orders and revenue | The trend: the review month against the months before it |
| `get_sales_summary` with `groupBy: "product"` or `"customer"` | Sales chart | Bars per product or customer, highest revenue first | Top products and best customers |
| `list_orders` | Orders table | One page of orders, newest first, with a Next page button | The orders behind the numbers, and large orders |
| `answer_business_question` | None (text only) | Rows for one question, such as slow-moving products or inactive customers | The watch list |

## Rules

- One chart per question. Don't call `get_sales_summary` twice with the same arguments, and don't draw your own chart or table of figures a widget already shows.
- Write your summary after the widgets, and refer to them ("the chart above") instead of repeating every bar.
- If the client shows no widgets, give the figures from the tool results' text as a short list. The review stays the same.
- `open_order_form` is for entering orders. It is never part of a review.
