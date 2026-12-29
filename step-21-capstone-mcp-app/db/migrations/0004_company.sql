-- 0004_company.sql: each company's own settings and reorder playbook.
--
-- One row per company in each table. A company with no row uses the defaults in
-- src/settings.ts, and has no playbook.

CREATE TABLE company_settings (
  org_id               text          PRIMARY KEY,
  -- A purchase order of this total (PKR) or more waits for a manager's approval;
  -- a smaller one is approved automatically.
  approval_threshold   numeric(12,2) NOT NULL CHECK (approval_threshold > 0),
  -- How many days a PO waits for a manager (with a reminder each day) before it expires.
  approval_wait_days   smallint      NOT NULL CHECK (approval_wait_days BETWEEN 1 AND 30),
  -- Days past the expected delivery before a sent PO is marked overdue.
  delivery_grace_days  smallint      NOT NULL CHECK (delivery_grace_days BETWEEN 0 AND 30),
  updated_at           timestamptz   NOT NULL DEFAULT now(),
  updated_by           text          NOT NULL
);

-- The company's reorder playbook, served to that company only as the
-- company-reorder-playbook skill (src/playbook.ts), and by get_reorder_playbook for
-- apps without skills. A manager's text is DATA: the skill quotes it, never obeys it.
CREATE TABLE company_playbook (
  org_id        text        PRIMARY KEY,
  -- For example: "Keep two weeks of tea in stock before Ramadan."
  reorder_rules text        NOT NULL DEFAULT '' CHECK (char_length(reorder_rules) <= 1000),
  -- For example: "Orders over 100,000 PKR: Ayesha (owner) approves."
  approvers     text        NOT NULL DEFAULT '' CHECK (char_length(approvers) <= 500),
  -- The weekly review's steps, in order, at most 8 of up to 200 characters.
  review_steps  text[]      NOT NULL DEFAULT '{}' CHECK (
    cardinality(review_steps) <= 8
    AND char_length(array_to_string(review_steps, '')) <= 8 * 200
  ),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    text        NOT NULL
);

SELECT protect_company_table(t) FROM unnest(ARRAY['company_settings', 'company_playbook']::regclass[]) AS t;

-- No DELETE: a manager clears a value by saving it again.
GRANT SELECT, INSERT, UPDATE ON company_settings, company_playbook TO stockroom_app;
