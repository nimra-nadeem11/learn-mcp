-- 0013_order_imports.sql: bulk order imports that run in the background (step 12).
--
-- bulk_import_orders records an import here, then puts its rows on a Cloudflare
-- queue in batches of 50. The Worker's queue consumer saves each row as an order and
-- writes one import_rows line per row: saved (with the order number) or failed (with
-- the reason). get_import_status reads both tables.
--
-- A queue can deliver a message more than once, so every write is keyed by the
-- import ID and the row number: a retried batch finds its rows already done and
-- skips them, and the unique index on orders refuses a second order for a row.

CREATE TABLE imports (
  org_id         text        NOT NULL,
  import_id      uuid        NOT NULL,
  -- The user who started it. The consumer re-checks that this user is still in the
  -- company, with a role that may import, before it writes each batch.
  started_by     text        NOT NULL,
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 500),
  -- running: batches are on the queue. done: every row is saved or failed.
  -- refused: the user lost the right to import mid-way, so the rest was not written.
  -- failed: the batches could not be put on the queue at all.
  status         text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'refused', 'failed')),
  stopped_reason text        CHECK (char_length(stopped_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id     text        NOT NULL,
  import_id  uuid        NOT NULL,
  -- The row's line in the CSV, counting the header as line 1, as a spreadsheet does.
  row_number integer     NOT NULL CHECK (row_number BETWEEN 2 AND 501),
  saved      boolean     NOT NULL,
  order_no   text,
  reason     text        CHECK (char_length(reason) <= 300),
  done_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  -- A saved row has its order number, a failed one says why.
  CHECK ((saved AND order_no IS NOT NULL) OR (NOT saved AND reason IS NOT NULL))
);

-- Which import row an order came from. Orders made any other way have NULLs, which
-- never clash. The company comes first, as in every other key on this table.
ALTER TABLE orders ADD COLUMN import_id uuid, ADD COLUMN import_row integer;
CREATE UNIQUE INDEX orders_org_import_row ON orders (org_id, import_id, import_row) WHERE import_id IS NOT NULL;

-- get_import_status shows a user their own newest imports first.
CREATE INDEX imports_started_by_idx ON imports (org_id, started_by, created_at DESC);

-- The same forced row-level security as every other business table.
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No DELETE: an import's record stays, like the orders it made.
GRANT SELECT, INSERT, UPDATE ON imports, import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM CURRENT_USER;
