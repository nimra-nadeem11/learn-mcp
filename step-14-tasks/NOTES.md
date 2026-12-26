Live server: https://learn-mcp-step-14.nimra-mcp.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 2 · total 2
Defence video: not recorded; my instructor told me not to make one.

# Step 14 notes: Long-running work with Tasks

## What I built and how to run it

- **`generate_sales_report`** (fromMonth, toMonth, `YYYY-MM`): starts the step 13 Workflow for any run of months, up to 60. A client that declares the Tasks extension (`io.modelcontextprotocol/tasks`) gets a task handle back (`resultType: "task"`, the taskId is the Workflow run ID). A client without it gets a plain `runId` and follows it with `get_report_status`.
- **`tasks/get`, `tasks/cancel`, `tasks/update`** (`src/tasks.ts`): the server advertises the extension and answers these methods. A task's state is never kept in memory: each call reads the report row in Neon and the live Workflow status. `queued`/`building` → `working`, `awaiting_confirmation` → `input_required`, `failed` → `failed`, `cancelled` → `cancelled`, a finished report → `completed` with the report as its result.
- **Progress:** the Workflow counts the orders first (`count-orders`), then saves `progress_done`/`progress_total` and a stage ("reading orders, page 2 of 3") after every page.
- **Confirmation for reports over 12 months:** the run moves to `awaiting_confirmation` and waits with `step.waitForEvent` (1 day). With Tasks the client gets an elicitation form in `inputRequests` and answers with `tasks/update`; without Tasks, `get_report_status` tells the model to ask the user and call `confirm_report`. When the answer arrives, the run checks it came from the user who started the report and that this user is still a member of the company. If not, or if they said no, or nobody answered in time, the report is cancelled with a clear reason.
- **Cancellation:** `tasks/cancel`, and for clients without Tasks the new `cancel_sales_report` tool, terminate the Workflow run and mark the report cancelled, so it can never be saved or published later. A report that has already finished is left alone.
- **TaskStatus widget** (`widgets/task-status/`, `ui://stockroom/task-status.html`): linked to `generate_sales_report` and `get_report_status`. It shows the progress bar and stage, the confirmation hint, then the report tables, and checks `get_report_status` every 5 seconds until the report rests.
- Kept from step 13: `start_sales_report`, `get_report_status`, `approve_report`. Migration `db/migrations/0015_report_tasks.sql` adds the month range, the progress columns and the statuses `awaiting_confirmation` and `cancelled`.

Run it: `npm install`, `npm run build:widgets`, `npm run typecheck`, `npm test` (21 files, 328 tests; `maxWorkers: 4` in `vitest.config.ts` because more test files at once timed out on my laptop), `npm run deploy`.

## Shared resources

Step 14 uses step 13's Neon branch (`step-13`, in both projects) and step 13's two Hyperdrive configs instead of new ones, because of the free-plan limits. It does not rotate the connector password, because that would break step 13 while it is still being graded. Migration 0015 only adds columns and statuses, so step 13 keeps working on the same tables. Step 14 has its own D1 (`learn-mcp-step-14-auth`), KV, queues and Workflow. To make room for the D1, I deleted `learn-mcp-step-08-auth` (noted in step 08's NOTES.md).

## Client support for Tasks

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) has no Tasks entry for Claude or ChatGPT (checked 2026-12-26). In my live tests (Claude Free, ChatGPT) neither client declared the extension, so both used the fallback: `generate_sales_report` returned a `runId`, and the model followed it with `get_report_status`, `confirm_report` and `cancel_sales_report`. The task handle, `tasks/get`, `tasks/update` and `tasks/cancel` are covered by the automated tests in `test/tasks.test.ts`.

## My decisions

- **Who can see and manage a report.** Only the report starter or an admin can view or cancel a report to protect company data. Only the starter can confirm it because they requested it.
- **Confirmation over 12 months.** Reports longer than 12 months need confirmation to avoid unnecessary work. If there is no response within one day, the report is cancelled.
- **When a task is completed.** A task is completed when the report is generated. Publishing is a separate step that requires admin approval.
- **A `cancel_sales_report` tool.** A separate cancel_sales_report tool makes cancellation possible for Claude and ChatGPT without relying on Tasks.
- **Sharing step 13's Neon branch and Hyperdrive.** Sharing the Neon branch and Hyperdrive saves resources and avoids exceeding the free-plan limits.

## Test plan for each client

| What | Claude (company A, distributor@example.com) | ChatGPT (company B, retailer@example.com) |
| --- | --- | --- |
| Start | "Generate a sales report from 2026-01 to 2026-06" → runId `356f1872…` | Same prompt → runId `fe1715f0…` |
| Watch | TaskStatus widget, then `get_report_status`: page 1 of 1, then the report | `get_report_status` card, then the report |
| Retrieve | 75 orders, PKR 2,321,270 = my own query on Neon for company A | 75 orders, PKR 2,321,270 = Neon for company B (the same demo data is seeded in each company) |
| Confirm | 2025-01 to 2026-06 (18 months): asked to confirm, "yes", report built | — |
| Decline | 2024-07 to 2026-06 (24 months): "no", report cancelled | — |
| Cancel | 2024-01 to 2026-06 while waiting: "cancel this report" → `cancel_sales_report`, row cancelled, Workflow run `terminated` (checked with `cf workflows instances get`) | — |
| Isolation | — | Company A's runId `356f1872…` in `get_report_status` and `cancel_sales_report`: "No report with this ID was found", and A's report stayed `awaiting_approval` |

## Tenant isolation

- `test/tasks.test.ts`: another company's task ID gets exactly the same error from `tasks/get`, `tasks/cancel` and `tasks/update` as an ID that doesn't exist (`-32602 Failed to retrieve task: Task not found`), and the task is untouched. Inside one company, another member is refused the same way, and an admin can cancel. `cancel_sales_report` answers another company's run like a missing one.
- **Authority at run time:** the test removes the starter while the task waits in `input_required`; when the answer arrives the run finds they are no longer a member and cancels the report ("left the company while it waited for confirmation") instead of continuing.
- `test/tenant-isolation.test.ts` and `test/tenancy/cross-tenant.test.ts` include `generate_sales_report`, `confirm_report` and `cancel_sales_report`.

## Screenshots

- `claude.png`: company A's 6-month report in the TaskStatus widget in Claude.
- `claude-report-status.png`: the same report through `get_report_status`.
- `claude-confirm.png`: the 18-month report after I confirmed it.
- `claude-decline.png`: the 24-month report cancelled when I said no.
- `claude-cancel.png`: a 30-month report cancelled with `cancel_sales_report`.
- `chatgpt.png`: company B's report in ChatGPT.
- `chatgpt-isolation.png` and `chatgpt-isolation-cancel.png`: company B asks for and tries to cancel company A's report, and is told there is no such report.

## Practice

Practice: 1 B, 2 D, 3 A, 4 B, 5 C, 6 A, 7 D, 8 C, 9 D, 10 A, 11 D, 12 C, 13 C, 14 B, 15 B

Marked against the key: 15 of 15 right.

## Reflection

- **What I learned:** I learned how to generate sales reports for different periods, check report status, and handle confirmation and cancellation.
- **What was difficult, and how I got past it:** Understanding report IDs, permissions, and cancellation was difficult. I learned to check the report status and use the correct tools.
- **What I will learn next on my own:** I will learn more about background tasks, report automation, and approval workflows.
