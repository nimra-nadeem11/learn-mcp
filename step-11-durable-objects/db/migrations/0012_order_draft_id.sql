-- 0012_order_draft_id.sql: which draft an order came from, so submitting a draft
-- twice can never record two orders.
--
-- submit_draft (step 11) saves the user's draft order, kept in their UserState
-- Durable Object, as a real order here. Every draft has a random ID. If the order is
-- saved but the reply is lost (a dropped connection, a timeout), the model may call
-- submit_draft again with the same draft still there. The unique index below lets the
-- server see that this draft's order already exists and return it, instead of
-- recording a second one. Orders made with create_order have no draft, so NULL.

ALTER TABLE orders ADD COLUMN draft_id uuid;

-- One order per draft within a company. NULLs don't clash, so ordinary orders are
-- unaffected. The company comes first, as in every other key on this table.
CREATE UNIQUE INDEX orders_org_draft_id ON orders (org_id, draft_id) WHERE draft_id IS NOT NULL;
