# Oracle comparison, 2026-12-27 17:36 UTC

Server: https://learn-mcp-step-18-staging.nimra-mcp.workers.dev/mcp. Match rule: money equal to the paisa, counts equal, top N same names in the same order (verification/oracle.md).

**13 of 13 as expected** (real cases match the oracle; planted cases are caught).

| Case | As | Tool | Result | Mismatch |
| --- | --- | --- | --- | --- |
| O1 | A | get_sales_summary | pass |  |
| O2 | A | get_sales_summary | pass |  |
| O3 | A | get_sales_summary | pass |  |
| O4 | A | get_sales_summary | pass |  |
| O5 | A | get_sales_summary | pass |  |
| O6 | A | list_orders | pass |  |
| O7 | A | get_sales_summary | pass |  |
| O8 | A | get_sales_summary | pass |  |
| O9 | A | list_orders | pass |  |
| O10 | B | search_sales_policy | pass |  |
| O11 | B | get_sales_summary | pass |  |
| O12 | A | get_sales_summary | pass |  |
| O13 | A | search_sales_policy | caught (planted wrong on purpose) | (discounts, 5) text does not say "above 5%" |
