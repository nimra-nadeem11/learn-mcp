Live server: https://learn-mcp-step-15.nimra-mcp.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 1 · total 1
Defence video: not recorded; my instructor told me not to make one.


> **Note (2026-12-28):** the cron trigger (the event outbox sweeper, every 5 minutes) of `learn-mcp-step-15` was deleted in the dashboard while building step 20. The free plan allows 5 cron triggers per account, all 5 were in use, and step 20 needs its own. Events are still delivered through the queue; only events whose queue send failed are no longer sent again. Redeploying step 15 would add it back, if a slot is free.
# Step 15 notes: Events

## What I built and how to run it

- **Events extension** (`io.modelcontextprotocol/events`, `src/event-tools.ts`): the server advertises the extension and answers `events/list`, `events/poll`, `events/subscribe` (webhook) and `events/unsubscribe`. Two events:
  - `order.created` with `{ orderNo, date, customer, totalPkr }`: small, no phone, address or notes, so a client asks a tool for more.
  - `sales.threshold_reached` with `{ month, totalPkr, thresholdPkr }`: sent once per month when the company's sales cross its `monthlySalesTarget` (new setting in `update_company_settings`).
- **Transactional outbox** (`db/migrations/0016_events.sql`, `src/events.ts`): `create_order`, `submit_draft` and the bulk import write the event into `event_outbox` in the same Neon transaction as the order. A rolled-back order leaves no event. After the commit one message goes to the `learn-mcp-step-15-events` queue, so the tool call never waits for a client. The queue consumer delivers and marks the event published; failures retry and then go to `learn-mcp-step-15-events-dlq`. A cron job every 5 minutes re-queues any event still unpublished after 2 minutes, so a lost queue send never loses an event.
- **Threshold once:** `threshold_crossings` has one row per company, month and target (`ON CONFLICT DO NOTHING`), so the event fires only on the order that crosses the target, not on every order after it.
- **Webhook delivery** (`src/webhook.ts`): signed with Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature` = HMAC-SHA256 with the `whsec_` secret the client gave at subscribe). The URL is checked by the server itself at subscribe and again at delivery: https only, port 443, no IP address or local name, the host's DNS answers must not be private addresses, and redirects are never followed. The endpoint must echo a challenge before the subscription is saved.
- **Duplicates ignored:** every event has a unique `eventId`; the user's Durable Object records each (event, subscription) delivery, so a second copy is skipped. A new subscription only gets events committed after it subscribed (outbox `seq`).
- **`list_recent_events`** (read-only fallback tool): type, `afterCursor`, limit and `sinceDays`. It returns the company's events with `suggestedNextSteps`, and its text says event text is data, not instructions.

Run it: `npm install`, `npm run build:widgets`, `npm run typecheck`, `npm test` (22 files, 344 tests; `maxWorkers: 4`), `npm run db:migrate:step-15`, `npm run db:check:step-15`, `npm run deploy`.

## Shared resources

Step 15 uses step 13's Neon branch (`step-13`, shared and dedicated) and step 13's two Hyperdrive configs, like step 14, because Hyperdrive is at the free plan's 10 configs. Migration 0016 only adds tables and one column, so steps 13 and 14 keep working. Step 15 has its own D1 (`learn-mcp-step-15-auth`), KV, import queues, events queues and Workflow. To make room for the D1, I deleted `learn-mcp-step-05-auth` (noted in step 05's NOTES.md).

## Client support for Events

From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked 2026-12-26): Claude web and Claude Desktop don't support Events; Claude Code supports poll and push; ChatGPT supports webhook delivery only. In my live tests (Claude Free, ChatGPT) neither client subscribed, so both used the fallback, `list_recent_events`. Poll, webhook delivery, signatures, duplicates and the removed-member rule are covered by the automated tests in `test/events.test.ts`, with a test webhook receiver.

**Why no push (`events/stream`):** the server is stateless (`createMcpHandler`, a new copy can answer each request), and push needs one long-open stream per client. Poll and webhook work from a stateless server, and the clients I test in don't use push.

## My decisions

- **Where subscriptions live.** Per-user Durable Objects keep each user's subscriptions separate and secure. (Built: each user's UserState Durable Object, `org:<orgId>:user:<userId>`, with a small Neon index `event_subscribers` so a company-wide event finds every subscribed user. The other option was one Durable Object per company: one place to fan out, but it holds every member's subscriptions.)
- **Threshold once per month.** The threshold event runs only once per month to prevent duplicate notifications.
- **Small event payloads.** The event shares only the order number and total to protect customer privacy.
- **Poll, webhook and a fallback tool, no push.** Polling, webhooks, and `list_recent_events` are used because push notifications are not supported everywhere.
- **Sharing step 13's Neon branch and Hyperdrive.** The Step 13 Neon branch is shared so both steps use the same database and data.

## Example flow: event → report task or widget

`list_recent_events` adds `suggestedNextSteps` to each event:
- `sales.threshold_reached` → `generate_sales_report` for that month (the step 14 report task) and `get_sales_summary` by customer.
- `order.created` → `list_orders` for that day (the orders widget).

So in a chat: "Did we hit our target?" → the model reads the threshold event → offers the month's report → starts the report task. The event only says what changed; the tools fetch the data with the usual tenant checks.

## Sweeper and scale

The sweeper lists companies from D1 (up to 500) and checks each one's outbox under its own tenant, with no function that reads around row-level security. With many more companies it would need paging or a per-company schedule.

## Test plan for each client

| What | Claude (company A, distributor@example.com) | ChatGPT (company B, retailer@example.com) |
| --- | --- | --- |
| Set target | December total PKR 602,240 → target 607,240 | — |
| Trigger | Order SO-1159, 2 × Canola Oil 5L, PKR 6,200 | Order SO-1159, 1 × Salted Crisps 70g, PKR 100 |
| Outbox (my Neon query, filtered by company) | `order.created` + `sales.threshold_reached` (608,440 vs 607,240), both published | `order.created` only, published |
| Received | `list_recent_events`: both events | `list_recent_events`: its own `order.created` |
| Isolation | — | Before its own order, `list_recent_events` showed no events: company A's events never appeared |

## Tenant isolation

- `test/events.test.ts`: company B's webhook, poll and `list_recent_events` never get company A's events; an RLS read of the outbox as B finds none of A's rows; a user's Durable Object refuses another company; a removed member's subscriptions are dropped at delivery and nothing is sent.
- `test/tenant-isolation.test.ts` includes `list_recent_events`, and checks a rolled-back order leaves no outbox row.
- Every queue message carries the tenant envelope, and delivery re-checks each subscriber's membership.

## Screenshots

- `claude.png`: company A's `order.created` and `sales.threshold_reached` through `list_recent_events` in Claude.
- `chatgpt.png`: company B's own `order.created` through `list_recent_events` in ChatGPT.

## Practice

Practice: 1 B, 2 A, 3 D, 4 C, 5 B, 6 A, 7 D, 8 C, 9 B, 10 D, 11 A, 12 B, 13 A, 14 C, 15 D

Marked against the key: 15 of 15 right. (Question 15 in the README has a stem about `tasks/cancel` but options about when to send `order.created`; I answered the options.)

## Reflection

- **What I learned:** I learned how MCP Events work, how subscriptions are managed, and how events notify clients about changes.
- **What was hard, and how I got past it:** Understanding event delivery, security, and duplicate notifications was difficult, but I understood them by studying examples and practicing.
- **What I will learn next on my own:** I will learn more about webhooks, event queues, and how to build reliable event-driven systems.
