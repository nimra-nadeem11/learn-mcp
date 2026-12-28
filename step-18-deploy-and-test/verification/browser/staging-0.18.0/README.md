# Level 3 on staging, release 0.18.0 (release gate)

**When:** 2026-12-27, about 22:40 PKT, staging version 2f28432a.
**Who drove it:** Nimra, by hand, in Chrome on claude.ai, with the "Stockroom Step 18 Staging (Nimra)" connector, signed in as the test user distributor@example.com (company A). The agent never typed a password.

| Case | Question typed | Widget | What it showed | Oracle | Result |
| --- | --- | --- | --- | --- | --- |
| B1 | Show me our monthly sales for 2026 as a chart. | salesChart (get_sales_summary) | 162 orders, PKR 5,581,380, 12 monthly bars, highest July, lowest January | O1, O3 | match |
| B2 | Show the orders from 23 March 2026. | ordersTable (list_orders) | 1 order: SO-1028, 2026-03-23, Hafiz Sons (Sialkot), 1 product, PKR 41,650 | O6 | match |
| B3 | Show orders from customer Zeta Mart. | ordersTable (list_orders) | 0 orders, PKR 0, "No orders match." Claude said none were found, invented nothing, and offered to search by city or order number (run 2026-12-28, after claude.ai's free limit reset) | O9 | match |

Screenshots: `B1-sales-chart.png`, `B2-orders-23-march.png`, `B3-zeta-mart-empty.png`. **3 of 3 match the oracle.**

**Noticed:** on B1, claude.ai first asked which connector to use ("Continue, using Stockroom Step 18 Staging (Nimra)"), the same as in step 17. On B2, Claude read "from 23 March" as that one day and offered to list everything since then.
