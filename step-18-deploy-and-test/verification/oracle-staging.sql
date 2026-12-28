-- Staging oracle for the 0.18.0 release gate (level 4, docs/agentic-app-verification.md).
-- The same questions as verification/oracle.sql, written from the table definitions only
-- (not from the server's code), for the STAGING data: Neon project learn-mcp, branch
-- step-13, database stockroom_staging. Run by Nimra in the Neon SQL Editor.
-- Staging company A = Jo6LeH8bCAZ0pZ5gLqMjPFnZtPy6hzKM (distributor@example.com)
-- Staging company B = VjqfwV2eVJ6JscraC0L0MkcHYQSlrPFe (retailer@example.com)
-- The editor's role bypasses row-level security, so every part filters org_id.
-- "Sales" = the sum of quantity x unit_price over each order's lines.

-- QUERY 1: the sales figures (one row per case)
WITH a AS (SELECT 'Jo6LeH8bCAZ0pZ5gLqMjPFnZtPy6hzKM'::text AS org),
     b AS (SELECT 'VjqfwV2eVJ6JscraC0L0MkcHYQSlrPFe'::text AS org),
     lines AS (
       SELECT o.org_id, o.order_id, o.order_no, o.order_date, c.name AS customer, p.name AS product,
              i.quantity * i.unit_price AS amount
       FROM orders o
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE o.org_id IN ((SELECT org FROM a), (SELECT org FROM b))
     )
SELECT 'O1 A 2026' AS case_, NULL AS item, COUNT(DISTINCT order_id) AS orders, SUM(amount) AS sales
  FROM lines WHERE org_id = (SELECT org FROM a) AND order_date BETWEEN '2026-01-01' AND '2026-12-31'
UNION ALL
SELECT 'O2 A Oct 2026', NULL, COUNT(DISTINCT order_id), SUM(amount)
  FROM lines WHERE org_id = (SELECT org FROM a) AND order_date BETWEEN '2026-10-01' AND '2026-10-31'
UNION ALL
SELECT 'O7 A Feb 2026', NULL, COUNT(DISTINCT order_id), SUM(amount)
  FROM lines WHERE org_id = (SELECT org FROM a) AND order_date BETWEEN '2026-02-01' AND '2026-02-28'
UNION ALL
SELECT 'O8 A 2025', NULL, COUNT(DISTINCT order_id), COALESCE(SUM(amount), 0)
  FROM lines WHERE org_id = (SELECT org FROM a) AND order_date BETWEEN '2025-01-01' AND '2025-12-31'
UNION ALL
SELECT 'O9 A Zeta Mart', NULL, COUNT(DISTINCT order_id), COALESCE(SUM(amount), 0)
  FROM lines WHERE org_id = (SELECT org FROM a) AND customer ILIKE '%Zeta Mart%'
UNION ALL
SELECT 'O11 B 2026', NULL, COUNT(DISTINCT order_id), SUM(amount)
  FROM lines WHERE org_id = (SELECT org FROM b) AND order_date BETWEEN '2026-01-01' AND '2026-12-31'
UNION ALL
SELECT 'O12 A Jul-Sep 2026', NULL, COUNT(DISTINCT order_id), SUM(amount)
  FROM lines WHERE org_id = (SELECT org FROM a) AND order_date BETWEEN '2026-07-01' AND '2026-09-30'
UNION ALL
(SELECT 'O3 A month', to_char(order_date, 'YYYY-MM'), COUNT(DISTINCT order_id), SUM(amount)
  FROM lines WHERE org_id = (SELECT org FROM a) AND order_date BETWEEN '2026-01-01' AND '2026-12-31'
  GROUP BY 2 ORDER BY 2)
UNION ALL
(SELECT 'O4 A top customer', customer, COUNT(DISTINCT order_id), SUM(amount)
  FROM lines WHERE org_id = (SELECT org FROM a) GROUP BY 2 ORDER BY 4 DESC LIMIT 3)
UNION ALL
(SELECT 'O5 A top product', product, NULL, SUM(amount)
  FROM lines WHERE org_id = (SELECT org FROM a) GROUP BY 2 ORDER BY 4 DESC LIMIT 3)
UNION ALL
(SELECT 'O6 A 23 March', order_no || ' ' || customer, 1, SUM(amount)
  FROM lines WHERE org_id = (SELECT org FROM a) AND order_date = '2026-03-23'
  GROUP BY order_no, customer ORDER BY order_no);

-- QUERY 2: company B's discount policy lines (O10)
SELECT document_id, line, content
FROM policy_passages
WHERE org_id = 'VjqfwV2eVJ6JscraC0L0MkcHYQSlrPFe'
  AND content ILIKE '%discount%'
ORDER BY document_id, line;

-- RESULT (Nimra, 2026-12-27, screenshots verification/sql/staging-query1-part1..3.png and
-- staging-query2-O10.png): every staging answer equals the production oracle in
-- verification/oracle.json (O1-O12). The staging demo data is the same seed, and the
-- staging test run added the same orders and imports as step 17's run (SO-1159, SO-1160,
-- 2 imported November orders), for both companies. So oracle.json is used unchanged for
-- the staging release gate.
