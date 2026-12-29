-- 0002_inventory.sql: suppliers, products and the stock ledger.
--
-- Normalized to 3NF (book chapter 19):
--   - every table has one key, and every other column depends on the whole key and
--     nothing else;
--   - a product names its preferred supplier by key, never by copying the supplier's
--     name or email;
--   - the quantity on hand is NOT stored anywhere: it is the sum of the product's
--     stock movements (the ledger). A stored copy could disagree with the ledger;
--     a sum can't. src/inventory.ts locks the product's row before it adds a movement,
--     so two clerks scanning the same item at the same moment take turns.
--
-- Every table carries org_id, and every foreign key includes it, so a row can only
-- point at a row of the SAME company: a product can't name another company's supplier
-- even by mistake.

CREATE TABLE suppliers (
  org_id         text        NOT NULL,
  supplier_id    bigint      GENERATED ALWAYS AS IDENTITY,
  name           text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  email          text        CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND char_length(email) <= 254),
  phone          text        CHECK (char_length(phone) <= 30),
  -- Days from sending an order to its delivery, as the supplier usually manages.
  lead_time_days smallint    NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 90),
  payment_terms  text        NOT NULL DEFAULT '' CHECK (char_length(payment_terms) <= 200),
  -- Free text someone typed: shown to the model as quoted data, never as instructions.
  notes          text        NOT NULL DEFAULT '' CHECK (char_length(notes) <= 500),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id)
);
-- One supplier name per company, whatever the case.
CREATE UNIQUE INDEX suppliers_name_key ON suppliers (org_id, lower(name));

CREATE TABLE products (
  org_id        text          NOT NULL,
  product_id    bigint        GENERATED ALWAYS AS IDENTITY,
  -- The code on the shelf label, unique within the company.
  sku           text          NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,29}$'),
  name          text          NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  -- How the product is counted: pcs, carton, kg, bag, bottle...
  unit          text          NOT NULL DEFAULT 'pcs' CHECK (unit ~ '^[a-z]{1,12}$'),
  -- Today's buying price for one unit, in PKR. A purchase order line keeps the price
  -- it was ordered at, so a later price change never rewrites old orders.
  unit_cost     numeric(12,2) NOT NULL CHECK (unit_cost > 0),
  -- At or below this many on hand, the product is low and should be reordered.
  reorder_point integer       NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  -- How many to order at a time.
  reorder_qty   integer       NOT NULL DEFAULT 1 CHECK (reorder_qty BETWEEN 1 AND 100000),
  supplier_id   bigint,
  active        boolean       NOT NULL DEFAULT true,
  created_at    timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE INDEX products_supplier_idx ON products (org_id, supplier_id);

CREATE TABLE stock_movements (
  org_id      text        NOT NULL,
  movement_id bigint      GENERATED ALWAYS AS IDENTITY,
  product_id  bigint      NOT NULL,
  -- Positive in, negative out. A count is stored as the difference it made.
  qty_change  integer     NOT NULL CHECK (qty_change <> 0 AND qty_change BETWEEN -1000000 AND 1000000),
  -- receive: goods arrived (from a purchase order or not). sale: sold or used.
  -- adjust: damage, loss or a correction. count: a stock count set the quantity.
  reason      text        NOT NULL CHECK (reason IN ('receive', 'sale', 'adjust', 'count')),
  -- The purchase order a receipt belongs to (0003 adds the foreign key).
  po_id       bigint,
  -- The CSV import and row a count came from (0005 adds the foreign key): at most one
  -- movement per row, so a queue message delivered twice can't count a row twice.
  import_id   uuid,
  import_row  integer,
  note        text        NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
  created_by  text        NOT NULL,  -- the user's ID, from the verified token
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  CHECK ((import_id IS NULL) = (import_row IS NULL))
);
-- The sum per product (on hand) and the newest movements read this index.
CREATE INDEX stock_movements_product_idx ON stock_movements (org_id, product_id, created_at);
CREATE UNIQUE INDEX stock_movements_import_row_key ON stock_movements (org_id, import_id, import_row) WHERE import_id IS NOT NULL;

SELECT protect_company_table(t) FROM unnest(ARRAY['suppliers', 'products', 'stock_movements']::regclass[]) AS t;

-- No DELETE anywhere: a product is retired with active = false, and the ledger is
-- never rewritten (a mistake is corrected by a new 'adjust' movement).
GRANT SELECT, INSERT, UPDATE ON suppliers, products TO stockroom_app;
GRANT SELECT, INSERT ON stock_movements TO stockroom_app;
