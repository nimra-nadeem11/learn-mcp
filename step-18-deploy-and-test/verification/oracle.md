# Business oracle: Stockroom step 17

The right answers to twelve business questions about my two test companies, worked out **by me** in the Neon SQL Editor (branch `step-13`, which steps 13 to 17 share), not from the server's code. The SQL is in `oracle.sql`: Claude drafted it from the table definitions only (it did not read the server's sales code), and I read each query and ran it myself, so every answer comes from my run, with a screenshot in `sql/`. Claude suggested the questions; I chose all twelve, the match rule and the browser driver (2026-12-27).

- **Company A**: Distributor Test's company, `qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi` (distributor@example.com)
- **Company B**: Retailer Test's company, `nYlqigqGSZflokZpxXMkddkKZQap2Miv` (retailer@example.com)
- **Data**: the live rows on 2026-12-27, which include the seed copy plus the orders and imports made during the step 12 to 17 tests. The SQL Editor's role bypasses row-level security, so every query of mine filters `org_id` itself.

## Match rule (decided before running)

- Money: equal to the paisa (two decimals), in PKR.
- Counts: exactly equal.
- Top N: the same names in the same order (and the same revenue for each, by the money rule).
- Empty result: the tool returns no rows or 0 orders, and invents nothing.
- Cross-tenant: the tool returns nothing from the other company (not found or empty), never the other company's row.

## Browser driver (level 3)

Claude in Chrome / the browser in the Claude app, on claude.ai with my "Stockroom Step 17" connector, signed in by me as company A. Chosen because it costs nothing and is the real client my users use. Limit: only company A, because Claude Free allows one custom connector; company B is checked over MCP only.

## Cases

| # | Asked as | Question | Kind | Tool (widget) | Oracle answer | How I got it |
| --- | --- | --- | --- | --- | --- | --- |
| O1 | A | What were our total sales for all of 2026? | money total | get_sales_summary (sales chart) | 162 orders, PKR 5,581,380.00 | O1 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O1.png |
| O2 | A | What were our sales in October 2026? | money total | get_sales_summary (sales chart) | 10 orders, PKR 482,160.00 | O2 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O2.png |
| O3 | A | Show sales by month for 2026 | twelve totals | get_sales_summary groupBy month (sales chart) | Jan 11 / 263,440.00; Feb 14 / 353,040.00; Mar 11 / 422,770.00; Apr 13 / 451,080.00; May 14 / 457,470.00; Jun 12 / 373,470.00; Jul 15 / 657,210.00; Aug 13 / 442,160.00; Sep 15 / 513,450.00; Oct 10 / 482,160.00; Nov 17 / 533,640.00; Dec 17 / 631,490.00 (orders / PKR) | O3 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O3.png |
| O4 | A | Who are our top 3 customers by revenue? | top N | get_sales_summary groupBy customer | 1. Green Valley Mart 821,050.00; 2. Pak Fresh Grocers 749,960.00; 3. Sea View Grocery 676,630.00 (PKR, all history) | O4 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O4.png |
| O5 | A | What are our top 3 products by revenue? | top N | get_sales_summary groupBy product | 1. Sella Rice 10kg 1,465,000.00; 2. Canola Oil 5L 1,036,650.00; 3. Basmati Rice 5kg 917,200.00 (PKR, all history) | O5 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O5.png |
| O6 | A | What did we sell on 23 March 2026? | date edge (a one-day range, from = to, on the last March day that has an order) | list_orders (orders table) | 1 order: SO-1028, Hafiz Sons, PKR 41,650.00 (31 March itself has no orders) | O6 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O6.png |
| O7 | A | How many orders did we get in February 2026? | date edge (28-day month) | get_sales_summary | 14 orders | O7 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O7.png |
| O8 | A | What were our sales in 2025? | empty result | get_sales_summary | 0 orders, PKR 0 (empty) | O8 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O8.png |
| O9 | A | Show orders for customer "Zeta Mart" | empty result | list_orders (orders table) | 0 orders (no such customer) | O9 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O9.png |
| O10 | B | How much discount can a salesperson give without approval? | cross-tenant (the two companies have different discount policies) | search_sales_policy | Up to 5%: B's discounts line 5, "Any discount above 5% needs the store manager's approval" (and never above 10%, line 6). A leak would show A's rules instead (11% to 20% with the sales manager's approval, never above 20%: A's discounts lines 5 and 6) | O10 in oracle.sql, run in the Neon SQL Editor; screenshots sql/O10.png and sql/O10-part2.png |
| O11 | B | What were our total sales for 2026? | money total, tenancy | get_sales_summary | 162 orders, PKR 5,581,380.00 (the same as A's O1: same demo data, so this checks the total, not isolation) | O11 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O11.png |
| O12 | A | How many orders did we get in July to September 2026? | count | get_sales_summary | 43 orders | O12 in oracle.sql, run in the Neon SQL Editor; screenshot sql/O12.png |

Why O10 changed: my first O10 asked company A for order SO-1160, made in company B. My SQL showed both companies have an SO-1160 with the same customer and total (sql/O10-SO-1160-in-both.png), and B has no order number that A lacks (sql/O10-no-B-only-order-numbers.png): both companies got the same demo data and the same test orders. So no sales figure can show a leak between them. The policy documents are the one thing that differs, so O10 uses them. For the same reason O11 may equal O1 and proves nothing about isolation by itself.

## O13: a planted wrong case (proves the comparison can fail)

All twelve real cases matched on the first run (2026-12-27), so, as the step asks, one case was added that is **wrong on purpose**: company A asks the discount question, but the expected answer is company B's rule ("above 5%", discounts line 5). A correct server gives A its own rule, so the comparison must FAIL this case. `scripts/verify-oracle.ts` marks it `planted` and reports `caught` when it fails as it should, or `MISSED` if it ever passes. If it passed, the comparison would also miss a real cross-tenant leak.
