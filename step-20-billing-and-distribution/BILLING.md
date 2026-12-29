# BILLING.md: plans, usage limits and payment for the Stockroom sales server

Step 20's design, written before the code (instruction 2) from book lessons [17.9](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/charging-for-a-connector/) and [20.15, "Where does the check of who has paid go?"](https://agentfactory.panaversity.org/building-ai-workers/mcp-apps/how-the-pieces-fit/#where-does-the-check-of-who-has-paid-go). Stripe runs in **test mode only**.

## 1. What we charge for: units

Every tool call costs **units**, counted per company per calendar month (UTC):

| Work | Units | Why |
| --- | --- | --- |
| Any tool call | 1 | One Worker request and usually one Neon transaction |
| `search_sales_policy`, `find_products` | 2 | Also one Workers AI embedding |
| `generate_sales_report`, `start_sales_report` | 1 per month the report covers (a year = 12) | A Workflow with one Neon query per month |
| `bulk_import_orders` | 1 per 50 rows | One queue message and one transaction per 50 rows |
| `get_my_plan`, `upgrade_plan` | 0 | A company must always be able to see its plan and upgrade, even at the limit |

## 2. The three plans

| Plan | Price (test mode) | Units a month | For |
| --- | --- | --- | --- |
| Free | $0 | 30 | Trying it: a few questions and one dashboard a day |
| Pro | $19 a month | 2,000 | One small distributor's sales team |
| Team | $49 a month | 10,000 | A bigger company with daily imports and reports |

**Do the limits cover the costs?** One unit costs us roughly $0.001 to $0.002 (Workers requests and CPU, Neon compute while a query runs, a bge-m3 embedding). The fixed costs are Cloudflare Workers Paid ($5 a month) and Neon Launch (about $19 a month) once we leave the free plans. So a Team company that uses all 10,000 units costs about $10 to $20 and pays $49, a full Pro company costs $2 to $4 and pays $19, and Free is capped at 30 units (a few cents) so free companies can't run up the bill. Prices are fixed per month, so a company knows at the start of the month what it will pay (lesson 17.9).

**A large share asks first.** If one call would use **10% or more** of the plan's monthly units (for example a year-long report, 12 units, on the Free plan's 30), the server first asks with a **form-mode elicitation** that states the units and the share ("This report uses 12 of your 30 monthly units (40%); 18 are left"). It reuses step 16's sealed `requestState` (bound to company, user, tool, arguments and a 5-minute expiry). A client without elicitation gets the step 16 two-call fallback.

## 3. Where the plan is checked: on the server, on every call

- `meterEveryTool(server, tenant)` in `src/billing-meter.ts` wraps every tool, like `auditEveryTool`. **Before** the tool runs, it works out the call's units and asks the company's meter to take them. Not in a tool description, a skill or a widget: the model and the client can't be trusted to enforce payment.
- At the limit, the tool does not run and returns a clear, recoverable tool error (not an HTTP error): the plan, the limit, the date it resets (the 1st of next month, UTC) and the upgrade link `/billing` that opens outside the chat.

## 4. Where usage is counted: one Durable Object per company

- `CompanyMeter`, a Durable Object named `org:<orgId>` by a new tenant helper `companyObjectName()` in `src/tenant.ts`, from the verified company only. One object per company, so one company's usage never counts against another's.
- A Durable Object runs one request at a time, so `consume(units, limit)` checks and adds in one step: twenty calls at once can't go past the limit.
- The month is the key (`2026-12`), so a new month starts at 0 by itself. A refused call adds nothing.

## 5. Where the plan is stored: Neon, the source of truth

New migration `0017_billing.sql` (shared database only, additive, row-level security forced like every business table):

- `company_plans` (`org_id` primary key, `plan`, `status`, `stripe_customer_id`, `stripe_subscription_id`, `plan_event_at`: the time of the Stripe event that set it). No row = Free.
- `checkout_sessions` (`session_id` primary key, `org_id`, `plan`, `created_by`, `created_at`): every Checkout session the server created, for which company.
- `stripe_events` (`event_id` primary key, `org_id`, `type`, `processed_at`): every event applied once.
- No function that gets around row-level security. The webhook has no signed-in user, so it reads the company the event claims (the `client_reference_id` and subscription `org_id` metadata this server set when it created the Checkout) and then looks **in that company only**, under its row-level security, for the session or subscription. (A first draft used a `SECURITY DEFINER` lookup function; the step 7 database check refuses any such function the connector can call, rightly, so it was dropped.)

The per-call check reads the plan through the settings cache (KV, `org:<orgId>:plan`, 60 seconds); the webhook deletes that entry, so a change shows within a call. Background jobs read the plan straight from Neon.

Billing tables live in the **shared** database even for an enterprise company with its own Neon project: `forBilling()` in `src/router.ts` opens it with the company set.

## 6. How payment happens: outside the chat

- **Upgrade from the chat:** `upgrade_plan` (owners and admins only; a member is refused) creates a Stripe Checkout session on the server for the signed-in company, records the session ID against that company in `checkout_sessions`, and returns `input_required` with a **URL-mode elicitation** that opens Stripe Checkout. Card details never pass through the chat, the model or a widget. A client without elicitation gets the same Checkout link as plain text.
- **The plan changes only when Stripe says so.** `POST /stripe/webhook` checks the `Stripe-Signature` on the **raw body** with the webhook secret (and a 5-minute timestamp window), then:
  1. takes the company the event claims, which only this server set (a user never chooses it);
  2. in one transaction for that company: the session (from `checkout_sessions`) or subscription (from `company_plans`) must be recorded for that company, or the event changes nothing (`unknown_company`); then insert the event ID (already there: do nothing, return 200), and apply it only if it is newer than `plan_event_at`;
  3. empties the plan cache.
  Events used: `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`.
- **`get_my_plan`** (and a small widget): plan, units used and left, the reset date and the `/billing` link. No checkout inside it.
- **`/billing`**: a plain page on the Worker (signed in with the same Better Auth session) listing the plans, with a button per plan that starts Checkout for the company's owner or admin.

## 7. Cancellations and queued work

A report or import carries the plan it started on (in its tenant envelope). Next to the membership and role re-check it already does, each run-time check also reads the company's plan from Neon; if the plan is now lower (cancelled to Free, or downgraded), the job stops with the reason `plan_changed` and does nothing more.

## 8. The ChatGPT listing setting

A listed ChatGPT plugin may not show plans, promote upgrades or link to checkout (OpenAI plugin guidelines 5.1). `UPGRADE_LINKS` (`on` or `off`, a plain text variable) turns off the upgrade link in limit messages and `get_my_plan`, and hides `upgrade_plan`, while the limits stay. This test deploy keeps it `on`; `DISTRIBUTION.md` says to set it `off` for a ChatGPT-listed build.

## 9. Secrets and rule changes

- New Worker secrets: `STRIPE_SECRET_KEY` (a test-mode key, `sk_test_…` or a restricted `rk_test_…`) and `STRIPE_WEBHOOK_SECRET` (`whsec_…`). The learner types them herself, into `.dev.vars` or at the `cf workers secrets update` prompt, never into a chat. Price IDs are not secrets: they go in `cloudflare.config.ts`.
- **Rule A5 changes first** (its own commit, before the code): Worker secrets may also be read in `src/billing.ts`, the only file that calls Stripe.
