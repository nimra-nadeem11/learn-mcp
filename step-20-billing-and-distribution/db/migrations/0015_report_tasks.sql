-- 0015_report_tasks.sql: sales reports as MCP tasks (step 14).
--
-- Step 14 puts the MCP Tasks extension in front of step 13's report Workflow. A
-- report can now cover any run of months (from_month to to_month), shows real
-- progress (pages read out of pages to read), can wait for the starter to confirm
-- a report longer than a year, and can be cancelled.
--
-- Additive only, on purpose: step 14 shares the step-13 Neon branch with step 13
-- (the free plan's 10 branches are all in use), so step 13's live Worker must keep
-- working on this table. Every new column may be NULL or has a default, and the
-- status list only grows. Step 13 never sees the new statuses: its companies are in
-- its own sign-in database, and row-level security keeps each company's rows apart.

-- The months the report covers, as the first day of each month. NULL on step 13's
-- year reports, which cover January to December of year.
ALTER TABLE reports ADD COLUMN from_month date;
ALTER TABLE reports ADD COLUMN to_month date;
ALTER TABLE reports ADD CONSTRAINT reports_months_check CHECK (
  (from_month IS NULL AND to_month IS NULL)
  OR (from_month IS NOT NULL AND to_month IS NOT NULL
      AND from_month <= to_month
      AND extract(day FROM from_month) = 1 AND extract(day FROM to_month) = 1)
);

-- Real progress for tasks/get and the TaskStatus widget: pages of orders read so
-- far, out of pages to read (counted before the first page). NULL until counted.
ALTER TABLE reports ADD COLUMN progress_done integer CHECK (progress_done >= 0);
ALTER TABLE reports ADD COLUMN progress_total integer CHECK (progress_total >= 0);

-- Two new statuses. awaiting_confirmation: a report longer than a year waits for
-- the user who started it to confirm (the task's input_required). cancelled: the
-- user said no, cancelled the task, or left the company while it waited.
ALTER TABLE reports DROP CONSTRAINT reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check CHECK (
  status IN ('queued', 'awaiting_confirmation', 'building', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled')
);
