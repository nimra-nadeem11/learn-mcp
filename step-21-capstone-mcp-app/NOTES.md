# Step 21 notes: Stockroom Inventory (capstone)

Live `/mcp` URL: https://learn-mcp-step-21.nimra-mcp.workers.dev/mcp

Staging: https://learn-mcp-step-21-staging.nimra-mcp.workers.dev/mcp

Hours spent on this step: about 5 hours so far (2026-12-29).

## Design (instruction 2, agreed 2026-12-29)

**Product.** Stockroom Inventory: an AI-native inventory and purchasing app for Stockroom's customers (small distributors and retailers). Staff run the stockroom by asking Claude or ChatGPT, and the right screen appears in the chat.

**Client needs (from the interview).**
1. A big purchase order needs a manager's approval, which can take days; then the app waits for the delivery and reminds people.
2. Customers keep stock counts and supplier price lists in Excel/CSV and want to upload a few hundred rows at once.
3. Managers review low stock every week using their own rules (a playbook).

### Tenants and roles

- One Better Auth organization per customer company. The company comes only from the verified token, never from tool input. Membership and role are re-checked in D1 on every request (step 7's tenant module).
- Roles: **manager** = Better Auth `owner` or `admin`; **staff** = `member`.
- Sample companies: **A, a distributor** (`distributor@example.com`, tested in claude.ai) and **B, a retailer** (`retailer@example.com`, tested in ChatGPT). Both are on the shared tier.

### Neon tables (3NF, `org_id` on every row, row-level security forced on every table)

| Table | What it holds |
| --- | --- |
| `company_settings` | per company: approval threshold, approval wait days, delivery grace days |
| `company_playbook` | per company: reorder rules and approvers (served by the skill) |
| `suppliers` | name, email, lead time in days, payment terms, notes |
| `products` | SKU (unique per company), name, unit, unit cost, reorder point, reorder quantity, preferred supplier |
| `stock_movements` | the ledger: receive, sale, adjust or count, with who, when, why and the PO or import row if any. On hand is the sum of a product's movements, so stock can never drift from its history |
| `purchase_orders` | supplier, status (draft, pending_approval, approved, sent, received, cancelled, rejected), created by, approved by, Workflow run |
| `purchase_order_lines` | product, quantity, unit cost |
| `purchase_order_events` | the PO's timeline: submitted, reminder, approved, sent, received |
| `stock_imports`, `stock_import_rows` | CSV import jobs and each row's result (ok or failed, with the reason) |

The Worker reaches Neon only through Hyperdrive as `stockroom_app` (no `BYPASSRLS`), with the company set per transaction by one helper.

### Tools (company always from the token)

| Tool | Who | Annotations | Screen |
| --- | --- | --- | --- |
| `list_products` (search, low stock only, page) | staff | read-only | **stock table** |
| `list_suppliers` | staff | read-only | text |
| `record_stock_movement` (receive, sale, adjust, count) | staff | write, not idempotent | text |
| `open_reorder_form` (low-stock items by supplier) | staff | read-only | **reorder form** |
| `show_inventory_dashboard` | staff | read-only | **dashboard** |
| `create_purchase_order` (draft, priced from the catalog) | staff | write | **PO card** |
| `list_purchase_orders`, `get_purchase_order` | staff | read-only | text / **PO card** |
| `submit_purchase_order` (starts the approval Workflow) | staff | write | text |
| `approve_purchase_order`, `reject_purchase_order` | manager | destructive, confirmed | text |
| `receive_purchase_order` (adds the delivery to stock, tells the Workflow) | staff | write, idempotent | text |
| `cancel_purchase_order` | manager | destructive, confirmed | text |
| `import_stock_csv` (stock count or price list), `get_import_status` | manager / staff | destructive, confirmed / read-only | text |
| `get_company_settings`, `update_company_settings` | staff / manager | read-only / destructive, confirmed | text |
| `get_reorder_playbook`, `update_reorder_playbook` | staff / manager | read-only / destructive, confirmed | text |
| `list_my_companies`, `list_company_members`, `invite_member`, `remove_member` | staff / manager | read-only / write / destructive, confirmed | text |

23 tools in all. **Changed from the first design while building:** `show_stock_table` merged into `list_products` (one tool, one screen, so the model can't pick the wrong one); `confirm_delivery` became `receive_purchase_order` and `bulk_import_stock` became `import_stock_csv` (clearer verbs); no `stock_levels` or `tenants` table (on hand is computed from the ledger, and there is no enterprise tier to route); `get_reorder_playbook`, `update_reorder_playbook` and the member tools were added for the skill fallback and the company core.

Errors are recoverable ("not found in your company", "needs a manager", "quantity must be positive"). A supplier, product or PO from another company always looks "not found".

### Core rows (all built)

Remote server and tools; sign-in with companies and roles; tenant isolation everywhere with a cross-tenant suite; business data in 3NF on Neon; four screens chosen from intent; security (threat model, audience checks, least privilege, elicitation confirmations, injection test on supplier and PO notes); tests, evals, logs and traces, `VERIFICATION.md` at four levels; **staging and production** with CI/CD and a release checklist; a price in `CLIENT.md` and here.

### Extras we chose (3)

**1. Workflows: purchase-order approval and delivery.**
- *Need:* a PO over the company's threshold waits for a manager, maybe for days; then it is sent, and the app waits for the delivery and reminds people if it is late.
- *Why simpler isn't enough:* a status column and manual tools can't wake up by themselves to remind or time out, and one long tool call would time out. A cron that scans every PO would need a cron slot (the free plan's 5 are used) and its own retry and state logic. A Workflow is exactly one job with ordered steps, `step.waitForEvent` for the approval and the delivery, `step.sleep` for reminders, and retries per step. Before approving and before sending, it re-checks the people's current membership and role in the database.
- *Running cost:* about 6 to 10 Workflow steps per PO. At a few hundred POs a month this is inside the Workers paid plan's included usage ($0 extra; free plan for the bootcamp).

**2. Queues: CSV import of a stock count or a supplier price list.**
- *Need:* a few hundred to a few thousand rows at once, with failed rows reported.
- *Why simpler isn't enough:* one tool call can't safely write thousands of rows within its time limit, and a failure halfway leaves no report. The queue splits rows into batches of 50, retries a failed batch, sends repeated failures to a dead-letter queue, and every write is idempotent by (import, row number), because delivery is at least once.
- *Running cost:* about 3 queue operations per 50 rows; a 2,000-row import is about 120 operations, far inside the included million a month ($0 extra).

**3. Skills over MCP: `weekly-reorder-review` plus a per-company playbook.**
- *Need:* every week a manager checks low stock, proposes orders and explains them using the company's own reorder rules and approvers.
- *Why simpler isn't enough:* a long tool description can't hold each company's own rules, and repeating the procedure in every chat is error-prone. A skill teaches the procedure once; the playbook is per company, listed and served only to that company with `cacheScope: "private"`.
- *Fallback:* where a client doesn't support Skills yet (ChatGPT), the same procedure is in the server instructions and a plain `get_reorder_playbook` tool, and the review works through the normal tools.
- *Running cost:* text served from the Worker and Neon; $0 extra.

### Extras we leave out (one line each)

- **Resources and prompts:** the catalog and supplier terms are reached through tools, and the skill replaces a "weekly stock check" prompt.
- **Company SSO:** no customer has asked for its own identity provider yet.
- **Enterprise tier (dedicated database):** no customer requires its own database; shared tables with RLS meet the need, and a dedicated database would cost another Neon project and Hyperdrive config.
- **Search by meaning:** the app doesn't answer questions from documents; supplier terms are short fields read by tools.
- **Workers KV cache:** settings are one small row read in the same transaction, so a cache adds staleness without a real speed gain.
- **Durable Objects:** a PO draft is a `draft` row in Neon, which is already consistent; per-user rate limits use Cloudflare's rate-limit binding (part of the security core).
- **Tasks:** no long-running report; the PO Workflow's status is read with `get_purchase_order`.
- **Events:** the client asked for reminders inside the app, not for pushes to other systems; the PO timeline shows them.
- **Self-serve billing:** Stockroom invoices this as an add-on for now; the price is in `CLIENT.md`.
- **Directory listing:** sold to Stockroom's existing customers, who connect it by URL.

### Resources (created 2026-12-29)

- A **new Neon project** `stockroom-inventory` with branches `production`, `staging` and `dev`.
- D1 `learn-mcp-step-21-auth` and `learn-mcp-step-21-staging-auth`; two Hyperdrive configs (production, staging), query caching off.
- Queues `learn-mcp-step-21-stock-imports` (+ `-dlq`) and the staging copies; Workflow `learn-mcp-step-21-po-approval` (+ staging).
- Workers `learn-mcp-step-21` and `learn-mcp-step-21-staging`. No KV, no cron.
- The free plan's D1 and Hyperdrive slots were full, so Nimra deleted step 18's two staging Hyperdrive configs and the D1 databases of steps 12 and 13 (2026-12-29; noted in those steps' NOTES).

## Architecture

```mermaid
flowchart LR
  U[Shop owner or worker<br/>in ChatGPT or Claude] --> H[AI app]
  H -->|MCP over HTTPS, bearer token| W[Worker learn-mcp-step-21<br/>/mcp: 23 tools, 4 widgets, 2 skills]
  W -->|sign-in, companies, roles| D1[(D1: Better Auth)]
  W -->|forTenant: SET app.tenant_id| HD[Hyperdrive<br/>caching off]
  HD --> N[(Neon Postgres<br/>row-level security on every table)]
  W -->|CSV rows| Q[Queue stock-imports]
  Q -->|consumer, idempotent| N
  Q -.->|failed 3 times| DLQ[Dead-letter queue]
  W -->|submit PO| WF[Workflow po-approval]
  WF -->|re-checks roles, waits for approval,<br/>marks sent, flags late deliveries| N
  W -->|audit log line per call| L[Workers Logs]
```

Each company's data is one `org_id` in shared tables, and the company always comes from the verified token. Staging has its own copy of every box (`TENANCY.md`, `cloudflare.config.ts`).

## Evaluation results (25 prompts, `evals/eval-prompts.md`)

| Client | Company | Result |
| --- | --- | --- |
| ChatGPT | B, retailer | 24 of 25 pass. P10 fails: it answered "show me that PO" from the card it had just created instead of calling `get_purchase_order`. P20 failed first: it applied a CSV row by row with `record_stock_movement`. I fixed two tool descriptions, redeployed staging and P20 passed |
| Claude (claude.ai) | A, distributor | 25 of 25 pass. P18 first answered from earlier in the same chat, so I reran it in a new chat and it called `get_reorder_playbook`. In P18 Claude also noticed that our sample playbook gives the wrong Ramadan date (18 February 2027 instead of about 8 February): a seed-data mistake, still to correct |

Every call was checked in the staging audit log (`npm run evals:log`). Oracle check on production: 5 of 5 (`VERIFICATION.md`). Client acceptance tests on production: 5 of 5 passed (`CLIENT.md`).

## Setup steps for a new client

1. The owner opens ChatGPT or Claude, adds the connector `https://learn-mcp-step-21.nimra-mcp.workers.dev/mcp` and creates an account on the sign-in page. Their company is created with them as admin.
2. Staff sign up the same way. The owner adds them to the company as members (`invite_member`); staff can record stock and create and submit orders, but can't approve big ones or change settings.
3. Ask: "Set our approval limit to Rs <amount>", and set the reorder playbook in their own words (`update_reorder_playbook`).
4. Add suppliers and products. For a shop with a spreadsheet, export it as CSV (`sku,quantity`) and say "Upload this stock count". Bad rows are reported, not guessed.
5. Run a 30-minute training on the demo script below, and agree on the five acceptance tests with the owner.

## Known limits and fallbacks

- **The model can skip a tool.** In evaluation P10, ChatGPT answered from an earlier card instead of calling the tool again. The figures were right that time, but an answer from an earlier message can be out of date. Fallback: ask "refresh PO-3", or press the card's Refresh button.
- **Confirmations.** Destructive tools ask to confirm. In a client without elicitation, the first call returns a confirmation request and the model must call again. That second call shows as an `error` line in the audit log, which is expected.
- **No delete for products, no sales or invoices, no automatic sending to suppliers.** The PO is marked "sent", and the owner still sends it on WhatsApp (`CLIENT.md` out of scope).
- **Approval is "at or above" the limit.** An order of exactly the limit waits for approval. Ayesha said "above"; to confirm with her.
- **Free-plan limits.** The Cloudflare account's free D1 and Hyperdrive slots are full. A new environment needs Workers Paid or an old step's resources deleted.
- **One shared database for every company.** There is no dedicated-database tier. A client that needs one is a separate project.

## Demo script (3 minutes, production, ChatGPT as the retailer)

| Time | Say or do | What they see |
| --- | --- | --- |
| 0:00 | "Ayesha General Store keeps stock in a register and Excel, and things run out suddenly." | |
| 0:20 | `What's running low?` | Stock table: Flour 8, Bread 12, Milk 30, value Rs 20,860 |
| 0:50 | `We just received 24 Milk 1L.` | Milk 30 → 54, no longer low |
| 1:15 | `Submit PO-2 for approval.` | Rs 34,800 is over the Rs 25,000 limit, so it waits for the owner |
| 1:45 | `Show me the stock of Distributor Test's company.` | Nothing from another shop |
| 2:05 | Paste a 2-row CSV with one wrong SKU, confirm | 1 saved, 1 failed: "SKU not found" |
| 2:35 | "Rs 2,000 a month, for 3 users. It saves about 4 hours a week." | |

## Price

**Rs 2,000 per company per month** for up to 3 users and 250 products. The costs behind it are in `CLIENT.md`: Cloudflare Workers Paid ($5) and Neon (free, then pay-as-you-go) are shared across clients, about Rs 1,000 a month per client with five clients, including half an hour of support. Ayesha said she can pay Rs 2,000.

## Required reading

Main pehle chhoti kiryana aur retail dukaanon ko inventory management ki service bechungi. Is mein stock records update karna aur low-stock items ki report banana shamil hoga. Main har weekly stock report ke 1,500 rupay charge karungi.

(I would first sell an inventory management service to small grocery and retail shops: keeping their stock records up to date and preparing the low-stock report. I would charge Rs 1,500 for each weekly stock report.)

## Practice questions

15 of 15 right (2026-12-29), answered in three sets of five and marked only at the end.

## Videos

Defence video: not recorded yet.
Demo video: not recorded yet.

## Reflection

- Is step mein maine seekha ke software ke bajaye client ko result aur mukammal service bechni chahiye.
- Mushkil CSV import mein ghalat SKU ka masla tha, jise maine SKU check karke samjha.
- Aage main AI Workers aur inventory automation ke bare mein mazeed seekhungi.
