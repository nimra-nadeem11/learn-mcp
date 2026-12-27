-- 0006_row_level_security.sql: Postgres itself keeps the companies apart.
--
-- Until now, one forgotten "WHERE org_id = ..." would show a user every
-- company's rows. From here on Postgres adds that condition to EVERY query.
--
-- For each table that holds company data:
--   ENABLE      turns the policies on.
--   FORCE       applies them to the table's OWNER as well, who otherwise skips them.
--   USING       decides which rows a query can see, update or delete.
--   WITH CHECK  decides which rows it may write, so nobody can save a row for
--               another company.
--
-- The company is app.tenant_id, set for one transaction by forTenant()
-- (src/db.ts). current_setting(..., true) is null when nothing was set, and
-- "org_id = null" is never true, so a query with no company sees NOTHING. That is
-- called failing closed.
--
-- The policy has no "TO <role>", so it covers every role. With a policy for the
-- connector only, FORCE would leave the owner with no policy at all, and the
-- owner's scripts would see no rows even with a company set.

DO $$
DECLARE
  t regclass;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'customers', 'categories', 'products', 'orders', 'order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ]::regclass[]
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
         USING      (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- list_orders reads the newest orders first and continues after the last one it
-- returned (date, then id). This index holds them in exactly that order, so
-- page 50 is as fast as page 1. It also does everything orders_date_idx did.
CREATE INDEX orders_page_idx ON orders (org_id, order_date, order_id);
DROP INDEX orders_date_idx;
