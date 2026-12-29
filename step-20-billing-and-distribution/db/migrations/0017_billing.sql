-- 0017_billing.sql: plans and Stripe payments (step 20, BILLING.md).
--
-- The server, not the model, decides on every call whether a company's plan allows
-- it. These tables are the truth for which plan a company is on; Stripe tells the
-- server when that changes, through a signed webhook (src/billing.ts). The usage
-- count itself is NOT here: it lives in each company's Durable Object, which counts
-- one call at a time.
--
-- The Worker always reads and writes these tables in the SHARED database
-- (forBilling() in src/router.ts), even for a company that has its own Neon project.
-- They are created in every database anyway, so all databases keep one schema.
--
-- Additive only, on purpose: step 20 shares the step-13 Neon branch with steps 13
-- to 19, whose live Workers never read these tables.

-- ------------------------------------------------------------ company_plans

-- One row per company that has ever started paying. No row: the Free plan.
CREATE TABLE company_plans (
  org_id                 text        PRIMARY KEY,
  plan                   text        NOT NULL CHECK (plan IN ('free', 'pro', 'team')),
  -- Stripe's subscription status (active, past_due, canceled, ...), kept for the record.
  status                 text        NOT NULL CHECK (length(status) <= 40),
  stripe_customer_id     text        CHECK (stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  stripe_subscription_id text        UNIQUE CHECK (stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  -- When Stripe created the event that set this row (seconds since 1970). An older
  -- event arriving late must not undo a newer one, so it is compared with this.
  plan_event_at          bigint      NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_plans
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_plans TO stockroom_app;
REVOKE TRUNCATE ON company_plans FROM CURRENT_USER;

-- --------------------------------------------------------- checkout_sessions

-- Every Stripe Checkout session the server created, and for which company. When a
-- payment completes, the webhook finds the company HERE, from the session ID, never
-- from the session's metadata or anything a client sent.
CREATE TABLE checkout_sessions (
  session_id  text        PRIMARY KEY CHECK (session_id ~ '^cs_[A-Za-z0-9_]{1,250}$'),
  org_id      text        NOT NULL,
  plan        text        NOT NULL CHECK (plan IN ('pro', 'team')),
  -- The owner or admin who asked for it, for the record.
  created_by  text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX checkout_sessions_org_idx ON checkout_sessions (org_id, created_at DESC);

ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_sessions
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON checkout_sessions TO stockroom_app;
REVOKE TRUNCATE ON checkout_sessions FROM CURRENT_USER;

-- ------------------------------------------------------------- stripe_events

-- Every Stripe event the server has applied. Stripe delivers at least once, so the
-- same event can come twice: the second insert finds the ID and does nothing.
CREATE TABLE stripe_events (
  event_id     text        PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'),
  org_id       text        NOT NULL,
  type         text        NOT NULL CHECK (length(type) <= 100),
  -- Whether it changed the plan, or was older than the change already applied.
  applied      boolean     NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stripe_events
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON stripe_events TO stockroom_app;
REVOKE TRUNCATE ON stripe_events FROM CURRENT_USER;
