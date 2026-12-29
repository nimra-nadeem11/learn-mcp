# Oracle comparison, 2026-12-29 14:57 UTC

Server: https://learn-mcp-step-21.nimra-mcp.workers.dev/mcp. Match rule: money equal to the paisa, counts and quantities equal, the same low SKUs (verification/oracle.md).

**5 of 5 as expected** (real cases match the oracle; planted cases are caught).

| Case | As | Tool | Result | Mismatch |
| --- | --- | --- | --- | --- |
| O1 | B | list_products | pass |  |
| O2-O3 | B | list_products | pass |  |
| O4-O5 | B | get_purchase_order | pass |  |
| X1 | A | list_products | pass |  |
| P1 | B | list_products | caught (planted wrong on purpose) | SGR-1KG on hand 85, oracle 95 |
