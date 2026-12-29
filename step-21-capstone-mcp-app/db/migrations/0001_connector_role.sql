-- 0001_connector_role.sql: Stockroom Inventory's least-privilege role for the Worker.
--
-- Two roles:
--   the OWNER (neondb_owner) runs these migrations and the scripts, and never serves
--     a request;
--   the CONNECTOR (stockroom_app) is what the deployed Worker signs in as, through
--     Hyperdrive. It can read and write business rows, and nothing else.
--
-- The role is made HERE, in SQL, not in the Neon console: a role made in the console
-- or API joins neon_superuser and gets BYPASSRLS, which skips every row-level
-- security policy. It starts NOLOGIN with no password, because this file is public;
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

-- USAGE lets a role name the things in a schema. CREATE (not given) would let it add
-- tables, functions or views of its own.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_app;

-- Every business table gets the same policy, so it is written once. FORCE applies it
-- to the table's owner too. The company is app.tenant_id, set for one transaction by
-- forTenant() (src/db.ts); with nothing set, current_setting(..., true) is null and
-- no row matches, so a query with no company sees NOTHING (failing closed).
-- USING decides which rows a query can see, change or delete; WITH CHECK which rows
-- it may write, so nobody can save a row for another company. No "TO <role>": the
-- policy covers every role, the owner's scripts included.
CREATE FUNCTION public.protect_company_table(t regclass) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s
       USING      (org_id = current_setting(''app.tenant_id'', true))
       WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  -- TRUNCATE empties a table without looking at any row, so row-level security
  -- can't stop it. The connector never gets it; take it from the owner too.
  EXECUTE format('REVOKE TRUNCATE ON %s FROM CURRENT_USER', t);
END
$$;
-- Only the owner (who runs migrations) may call it.
REVOKE EXECUTE ON FUNCTION public.protect_company_table(regclass) FROM PUBLIC;
