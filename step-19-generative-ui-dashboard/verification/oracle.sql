-- Oracle queries for verification/oracle.md. Drafted by Claude from the table
-- definitions only (not from the server's code), read and run by me in the Neon
-- SQL Editor: project learn-mcp, branch step-13, database neondb.
-- "Sales" = the sum of quantity x unit_price over each order's lines.
-- The editor's role bypasses row-level security, so every query filters org_id.
-- Company A = qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi, company B = nYlqigqGSZflokZpxXMkddkKZQap2Miv

-- O1  A: total sales for 2026
SELECT COUNT(DISTINCT o.order_id) AS orders, SUM(i.quantity * i.unit_price) AS sales
FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
  AND o.order_date BETWEEN '2026-01-01' AND '2026-12-31';

-- O2  A: sales in October 2026
SELECT COUNT(DISTINCT o.order_id) AS orders, SUM(i.quantity * i.unit_price) AS sales
FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
  AND o.order_date BETWEEN '2026-10-01' AND '2026-10-31';

-- O3  A: sales by month for 2026
SELECT to_char(o.order_date, 'YYYY-MM') AS month,
       COUNT(DISTINCT o.order_id) AS orders, SUM(i.quantity * i.unit_price) AS sales
FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
  AND o.order_date BETWEEN '2026-01-01' AND '2026-12-31'
GROUP BY 1 ORDER BY 1;

-- O4  A: top 3 customers by sales (all history)
SELECT c.name, SUM(i.quantity * i.unit_price) AS sales
FROM orders o
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
GROUP BY c.name ORDER BY sales DESC LIMIT 3;

-- O5  A: top 3 products by sales (all history)
SELECT p.name, SUM(i.quantity * i.unit_price) AS sales
FROM order_items i
JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
WHERE i.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
GROUP BY p.name ORDER BY sales DESC LIMIT 3;

-- O6  A: what we sold on 23 March 2026 (one row per order). 31 March had no orders
--     (sql/O6-31-march-empty.png); 23 March is the last March day with one (sql/O6-last-week-of-march.png).
SELECT o.order_no, c.name AS customer, SUM(i.quantity * i.unit_price) AS total
FROM orders o
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
  AND o.order_date = '2026-03-23'
GROUP BY o.order_no, c.name ORDER BY o.order_no;

-- O7  A: number of orders in February 2026
SELECT COUNT(*) AS orders
FROM orders o
WHERE o.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
  AND o.order_date BETWEEN '2026-02-01' AND '2026-02-28';

-- O8  A: sales in 2025 (expected to be empty)
SELECT COUNT(DISTINCT o.order_id) AS orders, COALESCE(SUM(i.quantity * i.unit_price), 0) AS sales
FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
  AND o.order_date BETWEEN '2025-01-01' AND '2025-12-31';

-- O9  A: orders for customer "Zeta Mart" (expected to be empty)
SELECT COUNT(*) AS orders
FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
  AND c.name ILIKE '%Zeta Mart%';

-- O10 first tries: does an order number tell the companies apart? (No: both have the same ones.)
SELECT o.org_id, o.order_no, c.name AS customer, SUM(i.quantity * i.unit_price) AS total
FROM orders o
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.order_no = 'SO-1160'
  AND o.org_id IN ('qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi', 'nYlqigqGSZflokZpxXMkddkKZQap2Miv')
GROUP BY o.org_id, o.order_no, c.name;

SELECT b.order_no, b.order_date
FROM orders b
WHERE b.org_id = 'nYlqigqGSZflokZpxXMkddkKZQap2Miv'
  AND NOT EXISTS (SELECT 1 FROM orders a
                  WHERE a.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi' AND a.order_no = b.order_no)
ORDER BY b.order_no;

-- O10 B: discount without approval. The policies differ per company.
SELECT org_id, document_id, line, content
FROM policy_passages
WHERE org_id IN ('qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi', 'nYlqigqGSZflokZpxXMkddkKZQap2Miv')
  AND content ILIKE '%discount%'
ORDER BY org_id, document_id, line;

-- O11 B: total sales for 2026
SELECT COUNT(DISTINCT o.order_id) AS orders, SUM(i.quantity * i.unit_price) AS sales
FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = 'nYlqigqGSZflokZpxXMkddkKZQap2Miv'
  AND o.order_date BETWEEN '2026-01-01' AND '2026-12-31';

-- O12 A: number of orders in July to September 2026
SELECT COUNT(*) AS orders
FROM orders o
WHERE o.org_id = 'qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi'
  AND o.order_date BETWEEN '2026-07-01' AND '2026-09-30';
