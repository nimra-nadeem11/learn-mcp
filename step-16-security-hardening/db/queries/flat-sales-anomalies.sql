-- The three anomalies of the flat spreadsheet (staging.flat_sales), shown with
-- queries. Run on the DEV branch only. The insert and delete demos run inside a
-- transaction that is rolled back, so they change nothing.

-- 1. UPDATE anomaly: a fact stored on many rows must be changed on all of them.
--    Rehman Traders moved to Hyderabad in July, but only some rows were updated,
--    so the sheet now gives the same customer two cities.
SELECT customer_name, customer_city, count(*) AS order_lines,
       min(order_date) AS first_seen, max(order_date) AS last_seen
FROM staging.flat_sales
WHERE customer_name = 'Rehman Traders'
GROUP BY customer_name, customer_city
ORDER BY first_seen;

--    The same problem hides elsewhere: one product, two categories.
SELECT product_name, category, count(*) AS order_lines
FROM staging.flat_sales
WHERE product_name = 'Mango Juice 1L'
GROUP BY product_name, category;

-- 2. INSERT anomaly: a new product can't be added until someone orders it,
--    because every row must be an order line (order_no, date, customer are NOT NULL).
BEGIN;
INSERT INTO staging.flat_sales (product_name, category, unit_price, quantity)
VALUES ('Basmati Rice 1kg', 'Rice & Grains', '540', '0');   -- fails: no order, no customer
ROLLBACK;

-- 3. DELETE anomaly: deleting an order can delete the only record of a customer.
--    Find the customer with the fewest orders, delete their orders, and their
--    email and city are gone from the database too.
SELECT customer_name, count(DISTINCT order_no) AS orders
FROM staging.flat_sales GROUP BY customer_name ORDER BY orders, customer_name LIMIT 1;
