-- 0014_sales_reports.sql: year-end sales reports built by a Cloudflare Workflow (step 13).
--
-- start_sales_report records a report here, then starts one Workflow run whose
-- instance ID is the report's run_id. The Workflow reads the year's orders in pages,
-- adds them up, saves the summary on this row and waits for an admin's approval
-- before it marks the report published. get_report_status reads this row (and the
-- run's status from Cloudflare); approve_report sends the run its approval event.
--
-- Every write is keyed by (org_id, run_id) and only moves the status forward, so a
-- step that is retried, or runs twice, leaves the same row behind.

CREATE TABLE reports (
  org_id         text        NOT NULL,
  run_id         uuid        NOT NULL,
  -- The member who started it. The Workflow re-checks that this user is still in
  -- the company before it builds the report, and again right before it publishes.
  started_by     text        NOT NULL,
  year           integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- queued: the run is created. building: reading and adding up orders.
  -- awaiting_approval: saved, waiting for an admin. published: approved and live.
  -- refused: someone lost the right before it could go on. expired: nobody approved
  -- in time. failed: a step kept failing after its retries.
  status         text        NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'building', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- The Workflow step the run is on, in plain words, for get_report_status.
  stage          text        NOT NULL DEFAULT 'queued' CHECK (char_length(stage) <= 100),
  -- The finished report: totals by month and the top products and customers. Small
  -- by design (about 30 rows); the raw orders stay in the orders table.
  summary        jsonb,
  approved_by    text,
  stopped_reason text        CHECK (char_length(stopped_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  PRIMARY KEY (org_id, run_id),
  -- A published report always says who approved it.
  CHECK (status <> 'published' OR (approved_by IS NOT NULL AND published_at IS NOT NULL AND summary IS NOT NULL))
);

-- get_report_status with no run ID shows the company's newest report.
CREATE INDEX reports_created_idx ON reports (org_id, created_at DESC);

-- The same forced row-level security as every other business table.
ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No DELETE: a report's record stays, like the orders it adds up.
GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;
REVOKE TRUNCATE ON reports FROM CURRENT_USER;
