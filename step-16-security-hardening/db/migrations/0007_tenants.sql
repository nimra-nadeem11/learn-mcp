-- 0007_tenants.sql: which database holds each company's data.
--
-- The tenant router (src/router.ts) reads the caller's row on every request, in the
-- SHARED database. A company with no row is on the shared tier, so this table only
-- needs the companies that are different. The same migrations run on every tenant
-- database, so a dedicated one has this table too, and leaves it empty.
--
-- database_binding is the NAME of a Hyperdrive binding, never a connection string.

CREATE TABLE tenants (
  org_id           text        PRIMARY KEY,
  tier             text        NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  database_binding text        NOT NULL DEFAULT 'HYPERDRIVE' CHECK (database_binding ~ '^HYPERDRIVE(_[A-Z0-9]+)*$'),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- The tier and the database must agree: an enterprise company is never sent to
  -- the shared database by a half-finished row.
  CHECK ((tier = 'shared') = (database_binding = 'HYPERDRIVE'))
);

-- Two companies can never be given the same dedicated database.
CREATE UNIQUE INDEX tenants_one_company_per_dedicated_database ON tenants (database_binding) WHERE tier = 'enterprise';

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read only for the connector: a bug in a tool must not move a company.
GRANT SELECT ON tenants TO stockroom_app;
REVOKE TRUNCATE ON tenants FROM CURRENT_USER;
