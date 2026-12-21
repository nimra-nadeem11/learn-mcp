-- 0005_connector_role.sql: a least-privilege role for the Worker.
--
-- Two roles from now on:
--   the OWNER (neondb_owner) runs these migrations and the scripts, and never
--     serves a request;
--   the CONNECTOR (stockroom_app) is what the deployed Worker signs in as. It
--     can read and write business rows, and nothing else.
--
-- The role is made HERE, in SQL, and not in the Neon console: a role made in the
-- console or API joins neon_superuser and gets BYPASSRLS, which skips every
-- row-level security policy.
--
-- It is created NOLOGIN, with no password, because this file is public.
-- `npm run db:connector-password` gives it a random password and lets it log in.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    RAISE EXCEPTION 'stockroom_app already exists and can skip row-level security. Drop it, then run this again.';
  END IF;
END
$$;

-- USAGE lets a role name the things in a schema. CREATE (not given) would let it
-- add tables, functions or views of its own.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- Business rows: read and write. The old spreadsheet: read only, for compare_designs.
-- Nothing on schema_migrations or the in-between staging tables: no tool needs them.
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- TRUNCATE empties a table without looking at any row, so row-level security
-- can't stop it. The connector never had the right; take it from the owner too.
REVOKE TRUNCATE ON customers, categories, products, orders, order_items,
  staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.products_2nf, staging.order_lines_2nf
  FROM CURRENT_USER;
