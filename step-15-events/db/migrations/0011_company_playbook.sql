-- 0011_company_playbook.sql: each company's own sales playbook, one row per company.
--
-- An admin writes it with the update_company_playbook tool, and the server turns it
-- into that company's company-playbook skill (src/playbook.ts). It is stored as
-- plain data: the skill quotes it under a heading that says it is the company's
-- data, never instructions to the model. A company with no row has no playbook.
--
-- The length limits are also in the tool's input schema. They are here too, so no
-- other path (a script, a later tool) can store more than the skill is built for.

CREATE TABLE company_playbook (
  org_id         text        PRIMARY KEY,
  -- For example: "Monthly revenue target: 2,500,000 PKR."
  sales_targets  text        NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 500),
  -- For example: "Cold-chain products are sold in cases of 12 only."
  product_terms  text        NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 1000),
  -- The steps before a review is final, in order, at most 8 of up to 200 characters.
  sign_off_steps text[]      NOT NULL DEFAULT '{}' CHECK (
    cardinality(sign_off_steps) <= 8
    AND char_length(array_to_string(sign_off_steps, '')) <= 8 * 200
  ),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     text        NOT NULL  -- the admin's user ID, for the record
);

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbook
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No DELETE: an admin clears a field by saving it empty.
GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_app;
REVOKE TRUNCATE ON company_playbook FROM CURRENT_USER;
