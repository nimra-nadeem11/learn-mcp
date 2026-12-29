Live server: https://learn-mcp-step-13.nimra-mcp.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 1 · total 1
Defence video: not recorded; my instructor told me not to make one.

# Step 13 notes: Durable jobs with Cloudflare Workflows

## What I built and how to run it

I built a sales reporting workflow that generates yearly sales reports, including total orders, revenue, monthly sales, top products, and top customers. I also added an approval system where any member can start a report, but only an admin can approve and publish it.

- Worker `learn-mcp-step-13`, D1 `learn-mcp-step-13-auth`, KV `learn-mcp-step-13-settings`, Hyperdrive `learn-mcp-step-13` and `learn-mcp-step-13-dedicated-1` (caching off), queues `learn-mcp-step-13-order-imports` and `-dlq` (renamed from step 12, so step 12 keeps its own messages), Neon branch `step-13` (parent `step-12`) in both `learn-mcp` and `learn-mcp-retailer`.
- **One Neon branch, not two.** The Neon free plan's 10-branch limit was reached in both projects, and the branches form a chain (each step's branch is the parent of the next), so only leaf branches can be deleted. I deleted `step-12-dev` and made only `step-13`; `.env.step-13-dev` points at the same branch. Migrations were tested on the test run's own Postgres first, and Neon's "Reset from parent" would undo a bad one.
- **The Workflow `generate_sales_report`** (`src/reports.ts`, class `GenerateSalesReport`, account-wide name `learn-mcp-step-13-generate-sales-report`). Declared in `cloudflare.config.ts` with `exports.workflow(...)`. The Worker starts runs through `exports.GenerateSalesReport` (`ctx.exports`), so there is **no `bindings.workflow` entry**: Cloudflare's docs say a Worker reaches its own Workflow through `ctx.exports`, and `bindings.workflow` is for another Worker's Workflow (the same choice as step 11's `UserState`). The tests add a test-only binding (`REPORT_WORKFLOW` in `vitest.config.ts`) because the test introspectors need one.
- **Its steps**, each with a fixed name, 3 retries (10, 20, 40 seconds apart) and a 1-minute timeout:

  | Step | What it does | What is saved | Why a retry is safe |
  | --- | --- | --- | --- |
  | `check-starter` | re-reads the starter's role in D1 | the role | read-only |
  | `read-page-1`, `read-page-2`, … | reads 500 of the year's orders after the last order ID (keyset paging) | only that page's totals (by month, product, customer, in paisa) and the last order ID, never the rows | read-only; the same page gives the same totals |
  | `compute-totals` | adds the pages up: 12 months, top 10 products, top 10 customers | the small report | pure arithmetic |
  | `save-report` | writes the report on its own row in `reports` | nothing | an `UPDATE` keyed by company and run ID: twice gives the same row |
  | `wait-for-approval` | `step.waitForEvent("report-approved")`, timeout 7 days | the approval (who, which request) | — |
  | `publish` | re-checks in D1 that the approver is still an admin and the starter still a member, then publishes or refuses | the outcome | `UPDATE … WHERE status = 'awaiting_approval'`: publishes at most once, and a retry checks the rights again |

  If nobody approves in 7 days, `mark-expired` ends the report as `expired`. If a step keeps failing after its retries, `record-failure` saves which step it was and the run fails (Cloudflare shows it as errored).
- **While it waits** the run hibernates: no CPU, nothing in memory, and a redeploy doesn't lose it. On the live server the two runs waited for approval and resumed after a redeploy in between.
- **Migration `0014_sales_reports.sql`:** a `reports` table (company, run ID, starter, year, status, stage, summary, approver, reason, times) with forced row-level security, and `SELECT, INSERT, UPDATE` for `stockroom_app` (no delete).
- **`start_sales_report`** `{ year }`: any member. Records the report, creates the Workflow run with the step 7 tenant envelope (`orgId`, `userId`, `requestId`) plus the year as params, and returns the run ID at once. Counts as a write for the step 11 rate limit. Annotations: not read-only, not destructive, not idempotent.
- **`get_report_status`** `{ runId? }`: read-only. Finds the run in the caller's own company only (row-level security plus an `org_id` filter), asks Cloudflare for the run's live status too (a run that crashed or was terminated can't update its row), and returns the status, the step it is on, any problem, what to do next and, once built, the report. No raw data.
- **`approve_report`** `{ runId }`: admins only. The run must be the company's and `awaiting_approval`; it sends the `report-approved` event to that one run. Approving a published report sends nothing. Annotations: not read-only, not destructive, idempotent.
- Run: `npm run dev`, `npm test`, `npm run deploy`. Fill a new company with sample data: `npm run db:seed:step-13 -- <org-id>`. Watch the runs: `npx cf workflows instances list --workflow-name learn-mcp-step-13-generate-sales-report`, then `npx cf workflows instances get <run-id> --workflow-name learn-mcp-step-13-generate-sales-report` for each step's output.
- **Checks:** typecheck clean, `npm test` 311 of 311 (20 files), deployed version `56a3698c`, `/mcp` answers 401 with resource metadata, both live runs `complete`.

## What the live test taught me

In Claude, `get_report_status` first sent the full report only in its structured result, and its text had just the totals. Claude read the text and called `get_sales_summary` three more times for the months, products and customers. I added the months and the top 5 products and customers to the text and redeployed; in ChatGPT the whole report then came from `get_report_status` alone.

## My decisions

- **Any member starts a report, only an admin approves it.** Any member can start a report, but only an admin can approve it to maintain proper control.
- **Approval waits 7 days, then the report expires.** The 7-day expiry prevents reports from staying pending forever.
- **`ctx.exports` instead of `bindings.workflow`.** `ctx.exports` makes shared workflow functions accessible without depending on workflow bindings.

## Testing a failed step

Automated (`test/reports.test.ts`): `read-page-1` is made to fail twice and `save-report` once, and the run still finishes with one report row; a step that fails every time ends as `failed`, and `get_report_status` names the step ("reading orders, page 1") and says to start a new report, without the raw error. Live, `npx cf workflows instances get <run-id> …` lists each step with its output and attempts.

## Prompts to test in Claude and ChatGPT

Use two companies: **A** = `distributor@example.com` (Claude), **B** = `retailer@example.com` (ChatGPT), each seeded with `npm run db:seed:step-13 -- <org-id>`.

1. **Start and check:** "Use start_sales_report to start the 2026 sales report. Then keep calling get_report_status with the runId every few seconds until the status is awaiting_approval, and show me the report: total orders, revenue, the months, and the top products and customers."
2. **Approve:** "I am an admin. Approve this report with approve_report, then check get_report_status until it is published, and tell me the final status."
3. **Isolation:** in A's Claude, "Use get_report_status with runId <B's run ID> and tell me exactly what it says. Then try approve_report with the same runId and tell me what it says."

## Test checklist

| Check | Claude (A) | ChatGPT (B) |
| --- | --- | --- |
| Start returns a run ID at once | ✅ run `b4e41d72-…` | ✅ run `ec8156ec-…` |
| Status reaches awaiting_approval with the report | ✅ 158 orders, PKR 5,533,930 (matches `get_sales_summary`) | ✅ same figures (same demo data), 12 months, top 10 |
| Admin approves, run publishes | ✅ published; Neon: `approved_by` set, `published_at` set | ✅ published |
| Cloudflare shows the run complete, all 6 steps | ✅ `cf workflows instances get` | ✅ `complete` |
| A can't see or approve B's run | ✅ both tools: "No report … was found in your company"; B's run unchanged | |
| Approver demoted between approval and publish: not published | tested in `test/reports.test.ts` | |
| Approver removed, or starter removed, before publish: not published | tested in `test/reports.test.ts` | |
| A failed step is retried; a step that keeps failing is reported | tested in `test/reports.test.ts` | |
| Nobody approves in time: expired | tested in `test/reports.test.ts` | |

## Tenant isolation

- Every run's params carry the tenant envelope (`orgId`, `userId`, `requestId`), checked with the step 7 `tenantEnvelopeSchema`. Every step's query goes through the tenant router into that company's database with row-level security on.
- The run ID is the report's ID, and both `get_report_status` and `approve_report` look it up in the caller's own company first. Another company's run gets the same "not found" as a run ID that exists nowhere (`test/reports.test.ts` checks the two texts are equal), and the event is never sent.
- `publish` re-checks both people in D1 right before writing, so a removal or demotion after approval stops it.
- No tool takes a company or user ID; the cross-tenant suite covers all three new tools and still passes.
- Live: Claude (A) asked for B's run and was told no such report exists in its company; Neon shows each report only in its own company.

## Screenshots

- `claude.png`: company A's report approved and published in Claude.
- `claude-report.png`: company A's report built and awaiting approval in Claude.
- `chatgpt.png`: company B's report approved and published in ChatGPT.
- `chatgpt-report.png`: company B's report built and awaiting approval in ChatGPT.
- `claude-isolation.png`: company A asks for and tries to approve company B's run, and is told there is no such report.

## Practice

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 C, 11 C, 12 A, 13 D, 14 B, 15 D

Marked against the key: 15 of 15 right.

## Reflection

- **What I learned:** I learned how to create durable workflows, handle approvals, manage retries, and publish reports safely.
- **What was difficult, and how I got past it:** Understanding workflow steps, retries, and approval events was difficult, but I understood them through practice questions and examples.
- **What I will learn next on my own:** I want to learn more about workflow automation, error handling, and building reliable multi-step workflows.

## Later note (2026-12-29)

The D1 sign-in database `learn-mcp-step-13-auth` was deleted on 2026-12-29 to make room for step 21 (the Cloudflare free plan allows 10 D1 databases). The code and the `step-13-done` tag are unchanged; signing in to the deployed `learn-mcp-step-13` Worker no longer works.
