-- 0003_second_normal_form.sql: SECOND NORMAL FORM (2NF).
--
-- The rule: in a table with a composite key, every other column depends on the
-- WHOLE key, not on part of it.
--
-- staging.sales_1nf has the key (org_id, order_no, product_name). Within one
-- company, check each column against it:
--   quantity, unit_price         -> need the whole key (this product, on this order). Fine.
--   order_date, customer_name,
--   customer_email, customer_city -> need only order_no. A PARTIAL dependency:
--                                    an order with 4 products repeats its date and
--                                    customer 4 times.
--   category                     -> needs only product_name. A PARTIAL dependency:
--                                    "Mango Juice 1L" is repeated on every line, and
--                                    the sheet calls it "Beverages" on some and
--                                    "Drinks" on others.
--
-- The fix: give each partial dependency its own table, keyed by the part it
-- depends on. Orders get one row per order, products one row per product, and
-- the lines keep only what needs the whole key.

-- One row per order: the facts that depend on order_no alone.
CREATE TABLE staging.orders_2nf (
  org_id          text NOT NULL,
  order_no        text NOT NULL,
  order_date      date NOT NULL,
  customer_name   text NOT NULL,
  customer_email  text NOT NULL,
  customer_city   text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

INSERT INTO staging.orders_2nf (org_id, order_no, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_no, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;
-- DISTINCT gives one row per order only because every line of an order agrees;
-- if two lines disagreed, the PRIMARY KEY above would make this INSERT fail,
-- and the whole migration would roll back. The key is the check.

-- One row per product: the fact that depends on product_name alone.
CREATE TABLE staging.products_2nf (
  org_id        text NOT NULL,
  product_name  text NOT NULL,
  category      text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

-- A product must now have ONE category, so the sheet's disagreement has to be
-- settled: keep the category the sheet used most often for that product
-- ("Beverages" 18 times beats "Drinks" 10 times for Mango Juice 1L).
INSERT INTO staging.products_2nf (org_id, product_name, category)
SELECT DISTINCT ON (org_id, product_name) org_id, product_name, category
FROM staging.sales_1nf
GROUP BY org_id, product_name, category
ORDER BY org_id, product_name, count(*) DESC, category;

-- The lines: only what depends on the whole key.
CREATE TABLE staging.order_lines_2nf (
  org_id        text          NOT NULL,
  order_no      text          NOT NULL,
  product_name  text          NOT NULL,
  unit_price    numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity      integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_no, product_name),
  FOREIGN KEY (org_id, order_no)     REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_lines_2nf (org_id, order_no, product_name, unit_price, quantity)
SELECT org_id, order_no, product_name, unit_price, quantity
FROM staging.sales_1nf;
