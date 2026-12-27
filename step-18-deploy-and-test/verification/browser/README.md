# Level 3: the running app in a real browser

**When:** 2026-12-27, 15:06 to 15:10 PKT (10:06 to 10:10 UTC), version d38c2325.
**Who drove it:** Nimra, by hand, in Chrome on claude.ai, with the "Stockroom Step 17" connector, signed in as the test user distributor@example.com (company A). The agent never typed a password. Each call was checked in the audit log as company A (`qJ5Dyk…`).

| Case | Question typed | Widget | What it showed | Oracle | Result |
| --- | --- | --- | --- | --- | --- |
| B1 | Show me our monthly sales for 2026 as a chart. | salesChart (get_sales_summary) | 162 orders, PKR 5,581,380, 12 monthly bars, highest July; text: Jan 263,440, Jul 657,210, Dec 631,490 | O1, O3 | match |
| B2 | Show the orders from 23 March 2026. | ordersTable (list_orders) | 1 order: SO-1028, 2026-03-23, Hafiz Sons (Sialkot), 1 product, PKR 41,650 | O6 | match |
| B3 | Show orders from customer Zeta Mart. | ordersTable (list_orders) | 0 orders, PKR 0, "No orders match." Claude said none were found and invented nothing | O9 | match |

Screenshots: `B1-sales-chart.png`, `B2-orders-23-march.png`, `B3-zeta-mart-empty.png`.

**Noticed:** on B1, Claude first asked which connector to use, and Nimra clicked "Continue, using Stockroom Step 17" before the tool ran. B2 and B3 ran the tool straight away. This is how claude.ai picks a connector, not a server fault.

**Not checked:** the browser console (no developer tools were opened, so console errors are not recorded), the bars' heights against each month's figure (read only the totals and the three months in Claude's text), and ChatGPT (level 3 was run in Claude only).
