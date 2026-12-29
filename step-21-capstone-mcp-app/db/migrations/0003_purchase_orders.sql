-- 0003_purchase_orders.sql: purchase orders, their lines and their timeline.
--
-- A purchase order (PO) moves forward only:
--   draft -> pending_approval -> approved -> sent -> received
--   draft -> approved (under the company's approval threshold) -> sent -> received
--   and it can end as rejected, cancelled, expired (nobody approved in time) or
--   refused (the people behind it lost the right before it was sent).
-- The approval Workflow (src/po-workflow.ts) waits for the manager and the delivery,
-- adds reminders to the timeline, and sends the order. Its run ID is on the PO.
--
-- 3NF: the PO's total is NOT stored; it is the sum of its lines. A line keeps the
-- unit cost the product had when it was ordered: that is a fact about the order, not
-- a copy of the product's current price.

CREATE TABLE purchase_orders (
  org_id         text        NOT NULL,
  po_id          bigint      GENERATED ALWAYS AS IDENTITY,
  -- The number people say: PO-1, PO-2... per company (src/purchase-orders.ts).
  po_no          integer     NOT NULL CHECK (po_no > 0),
  supplier_id    bigint      NOT NULL,
  status         text        NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'pending_approval', 'approved', 'sent', 'received', 'rejected', 'cancelled', 'expired', 'refused')),
  note           text        NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
  created_by     text        NOT NULL,
  submitted_by   text,
  submitted_at   timestamptz,
  -- Who approved it: a manager's user ID, or 'auto' for an order under the threshold.
  approved_by    text,
  approved_at    timestamptz,
  sent_at        timestamptz,
  -- The day delivery is expected: sent_at plus the supplier's lead time.
  expected_on    date,
  received_by    text,
  received_at    timestamptz,
  -- Why it was rejected, cancelled, refused or expired.
  closed_reason  text        CHECK (char_length(closed_reason) <= 300),
  run_id         uuid        UNIQUE,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_no),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  -- Each status carries the facts that got it there.
  CHECK (status = 'draft' OR (submitted_by IS NOT NULL AND submitted_at IS NOT NULL)),
  CHECK (status NOT IN ('approved', 'sent', 'received') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK (status NOT IN ('sent', 'received') OR sent_at IS NOT NULL),
  CHECK (status <> 'received' OR (received_by IS NOT NULL AND received_at IS NOT NULL))
);
CREATE INDEX purchase_orders_status_idx ON purchase_orders (org_id, status, created_at DESC);

CREATE TABLE purchase_order_lines (
  org_id     text          NOT NULL,
  po_id      bigint        NOT NULL,
  product_id bigint        NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  unit_cost  numeric(12,2) NOT NULL CHECK (unit_cost > 0),
  -- Each product once per order.
  PRIMARY KEY (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- The PO's timeline, newest last: who did what, and the Workflow's reminders.
CREATE TABLE purchase_order_events (
  org_id   text        NOT NULL,
  event_id bigint      GENERATED ALWAYS AS IDENTITY,
  po_id    bigint      NOT NULL,
  kind     text        NOT NULL CHECK (kind IN (
             'created', 'submitted', 'auto_approved', 'approved', 'rejected', 'approval_reminder',
             'sent', 'delivery_reminder', 'overdue', 'received', 'cancelled', 'expired', 'refused')),
  -- The user's ID, 'workflow' for the approval Workflow, or 'auto'.
  actor    text        NOT NULL,
  note     text        NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
  at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id)
);
CREATE INDEX purchase_order_events_po_idx ON purchase_order_events (org_id, po_id, event_id);

-- A receipt's stock movements name their PO, in the same company.
ALTER TABLE stock_movements ADD FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id);
-- A PO is received once: a second receipt of the same product for the same PO is refused.
CREATE UNIQUE INDEX stock_movements_po_receipt_key ON stock_movements (org_id, po_id, product_id) WHERE po_id IS NOT NULL;

SELECT protect_company_table(t) FROM unnest(ARRAY['purchase_orders', 'purchase_order_lines', 'purchase_order_events']::regclass[]) AS t;

-- No DELETE: a PO is closed with a status, never removed, and its lines are fixed
-- once it is created (cancel it and create another to change them).
GRANT SELECT, INSERT, UPDATE ON purchase_orders TO stockroom_app;
GRANT SELECT, INSERT ON purchase_order_lines, purchase_order_events TO stockroom_app;
