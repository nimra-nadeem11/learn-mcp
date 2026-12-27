-- 0008_company_settings.sql: each company's own settings, one row per company.
--
-- They are business data, so they live beside the company's sales: in the shared
-- database, or in its own one. src/settings.ts keeps a short-lived copy in Workers
-- KV, but this table is the truth. A company with no row uses the server's defaults.

CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY,
  currency                text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- An order of this total or more counts as a large order. Null: no threshold.
  sales_threshold         numeric(14,2) CHECK (sales_threshold > 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  updated_by              text          NOT NULL  -- the admin's user ID, for the record
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No DELETE: no tool removes settings. Closing a company is the operator's job.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM CURRENT_USER;
