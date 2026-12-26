-- 0016_events.sql: business events with a transactional outbox (step 15).
--
-- Step 15 lets the server tell clients when something happens: a new order
-- (order.created) or a month's sales crossing the company's monthly target
-- (sales.threshold_reached). An event is written to event_outbox IN THE SAME
-- TRANSACTION as the order that caused it, so a rolled-back order never leaves an
-- event behind, and a committed order always does. After the commit the Worker puts
-- a message on its events queue, and the queue consumer delivers the outbox's
-- unpublished events. If that send fails, the outbox still holds them, and the
-- sweeper (a cron trigger) sends them later. So no event is lost. The sweeper
-- checks each company in that company's own transaction, under row-level security:
-- no function here lets anything read around the policies.
--
-- Additive only, on purpose: step 15 shares the step-13 Neon branch with steps 13
-- and 14 (the free plan's 10 branches are all in use). Their live Workers never
-- read these tables, and the new settings column may be NULL.

-- ------------------------------------------------------------------ the outbox

CREATE TABLE event_outbox (
  org_id       text        NOT NULL,
  -- The order events are read in, for events/poll cursors and list_recent_events.
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  -- The event's ID. Every copy of a delivery carries it, so a client (and each
  -- user's Durable Object) can drop a copy it has already seen.
  event_id     uuid        NOT NULL,
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- The small payload (src/events.ts defines and checks it): IDs and totals, never
  -- a full record or anyone's personal data.
  data         jsonb       NOT NULL CHECK (octet_length(data::text) <= 2000),
  -- The request that caused it, from the step 7 tenant envelope.
  user_id      text        NOT NULL,
  request_id   uuid        NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- Set once the queue consumer has handed the event to every subscriber. NULL:
  -- not yet, so the sweeper will send it again.
  published_at timestamptz,
  PRIMARY KEY (org_id, event_id),
  UNIQUE (seq)
);

-- The consumer and the sweeper look for unpublished events, oldest first.
CREATE INDEX event_outbox_unpublished_idx ON event_outbox (org_id, seq) WHERE published_at IS NULL;
-- events/poll and list_recent_events read a company's events in order.
CREATE INDEX event_outbox_seq_idx ON event_outbox (org_id, seq);

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- DELETE only for the sweeper's clean-up of events older than 30 days.
GRANT SELECT, INSERT, UPDATE, DELETE ON event_outbox TO stockroom_app;
REVOKE TRUNCATE ON event_outbox FROM CURRENT_USER;

-- ------------------------------------------------- the monthly sales target

-- When a month's sales reach this total, sales.threshold_reached is sent once for
-- that month. NULL: no target, no event. (sales_threshold, from step 7, is a
-- different setting: the size of one large order.)
ALTER TABLE company_settings ADD COLUMN monthly_sales_target numeric(14,2) CHECK (monthly_sales_target > 0);

-- One row per company, month and target that was crossed. The insert that adds the
-- row is what emits the event, so the same target in the same month is announced
-- once, even if orders keep coming or a backdated order crosses it again.
CREATE TABLE threshold_crossings (
  org_id      text          NOT NULL,
  month       date          NOT NULL CHECK (extract(day FROM month) = 1),
  target      numeric(14,2) NOT NULL CHECK (target > 0),
  event_id    uuid          NOT NULL,
  crossed_at  timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, month, target)
);

ALTER TABLE threshold_crossings ENABLE ROW LEVEL SECURITY;
ALTER TABLE threshold_crossings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON threshold_crossings
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON threshold_crossings TO stockroom_app;
REVOKE TRUNCATE ON threshold_crossings FROM CURRENT_USER;

-- --------------------------------------------------- who subscribed to what

-- An index for fan-out, nothing more: which members of a company have a webhook
-- subscription to which event. The subscription itself (the URL, the signing
-- secret, what was already delivered) lives in that user's UserState Durable
-- Object, never here. Without this index, a company-wide event would have to ask
-- every member's object whether it cares.
CREATE TABLE event_subscribers (
  org_id     text        NOT NULL,
  user_id    text        NOT NULL,
  name       text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id, name)
);

ALTER TABLE event_subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_subscribers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_subscribers
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON event_subscribers TO stockroom_app;
REVOKE TRUNCATE ON event_subscribers FROM CURRENT_USER;
