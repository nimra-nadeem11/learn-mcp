-- 0002_first_normal_form.sql: FIRST NORMAL FORM (1NF).
--
-- The rule: every cell holds ONE value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: ten rows hold several products in one
-- cell, such as product_name = 'Black Tea 950g; UHT Milk 1L', with matching
-- lists in category, unit_price and quantity. A query can't total "UHT Milk"
-- sales without picking those strings apart, and because of them unit_price
-- and quantity had to be text, so Postgres can't even check they are numbers.
--
-- The fix: one row per product per order. Each "A; B" row becomes two rows,
-- the four lists are split together (the first product goes with the first
-- price and the first quantity), and price and quantity get real types and
-- CHECK constraints. Every row now has a key: (org_id, order_no, product_name).

CREATE TABLE staging.sales_1nf (
  org_id          text          NOT NULL,
  order_no        text          NOT NULL,
  order_date      date          NOT NULL,
  customer_name   text          NOT NULL,
  customer_email  text          NOT NULL,
  customer_city   text          NOT NULL,
  product_name    text          NOT NULL,
  category        text          NOT NULL,
  unit_price      numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity        integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_no, product_name)
);

INSERT INTO staging.sales_1nf
  (org_id, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT f.org_id, f.order_no, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       trim(u.product_name), trim(u.category), trim(u.unit_price)::numeric, trim(u.quantity)::integer
FROM staging.flat_sales AS f
-- unnest() with four arrays walks them side by side: item 1 of each, then item 2...
-- A normal row has one item in each, so it comes through unchanged.
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS u(product_name, category, unit_price, quantity);
