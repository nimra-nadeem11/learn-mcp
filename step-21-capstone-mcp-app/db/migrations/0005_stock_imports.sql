-- 0005_stock_imports.sql: CSV imports of a stock count or a supplier price list, run
-- in the background by a Cloudflare queue (src/imports.ts).
--
-- import_stock_csv records an import here, then puts its rows on the queue in
-- batches of 50. The consumer handles each row and writes one stock_import_rows line
-- per row: saved, or failed with the reason. get_import_status reads both tables.
--
-- A queue can deliver a message more than once, so every write is keyed by the import
-- ID and the CSV row number: a retried batch finds its rows done and skips them.

CREATE TABLE stock_imports (
  org_id         text        NOT NULL,
  import_id      uuid        NOT NULL,
  -- stock_count: sku,counted (sets the quantity on hand). price_list: sku,unit_cost.
  kind           text        NOT NULL CHECK (kind IN ('stock_count', 'price_list')),
  -- The manager who started it. The consumer re-checks, before each batch, that this
  -- user is still a manager of the company.
  started_by     text        NOT NULL,
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 2000),
  -- running: batches are on the queue. done: every row is saved or failed.
  -- refused: the user lost the right mid-way, so the rest was not written.
  -- failed: the batches could not be put on the queue at all.
  status         text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'refused', 'failed')),
  stopped_reason text        CHECK (char_length(stopped_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id)
);
CREATE INDEX stock_imports_started_by_idx ON stock_imports (org_id, started_by, created_at DESC);

CREATE TABLE stock_import_rows (
  org_id     text        NOT NULL,
  import_id  uuid        NOT NULL,
  -- The row's line in the CSV, the header being line 1, as a spreadsheet shows it.
  row_number integer     NOT NULL CHECK (row_number BETWEEN 2 AND 2001),
  saved      boolean     NOT NULL,
  reason     text        CHECK (char_length(reason) <= 300),
  done_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES stock_imports (org_id, import_id),
  CHECK (saved OR reason IS NOT NULL)
);

-- A count's movement names the import it came from, in the same company.
ALTER TABLE stock_movements ADD FOREIGN KEY (org_id, import_id) REFERENCES stock_imports (org_id, import_id);

SELECT protect_company_table(t) FROM unnest(ARRAY['stock_imports', 'stock_import_rows']::regclass[]) AS t;

-- No DELETE: an import's record stays, like the changes it made.
GRANT SELECT, INSERT, UPDATE ON stock_imports, stock_import_rows TO stockroom_app;
