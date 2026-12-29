Live server: https://learn-mcp-step-12.nimra-mcp.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 6 · total 6
Defence video: not recorded; my instructor told me not to make one.

# Step 12 notes: Background work with Queues

## What I built and how to run it

In Step 12, I built a bulk import tool that imports many orders at once from a CSV file in the background. I also built status checking, which shows how many orders were saved and which rows had errors.

- Worker `learn-mcp-step-12`, D1 `learn-mcp-step-12-auth`, KV `learn-mcp-step-12-settings`, Hyperdrive `learn-mcp-step-12` and `learn-mcp-step-12-dedicated-1` (caching off), Neon branches `step-12` and `step-12-dev` in both `learn-mcp` and `learn-mcp-retailer`, all made from `step-11`.
- **Queues:** `learn-mcp-step-12-order-imports` and its dead-letter queue `learn-mcp-step-12-order-imports-dlq`, both consumed by this same Worker (`triggers.queue` in `cloudflare.config.ts`). Settings: up to 10 messages per batch or 5 seconds, 3 retries 30 seconds apart, then the dead-letter queue, at most 2 batches at once so a big import can't use up Neon's connections. The producer binding is `ORDER_IMPORTS` (`bindings.queue`). The step number in each name keeps a later step from taking this step's messages.
- **`bulk_import_orders`** (`src/import-tools.ts`, `src/imports.ts`): takes CSV text with the header `date,customer,product,quantity` (one row = one order of one product, empty date = today), at most 500 rows and 100,000 characters. It checks the header and size, records the import in a new `imports` table in Neon, splits the rows into batches of 50 and sends them in one `sendBatch`, each message carrying the step 7 tenant envelope (`orgId`, `userId`, `requestId`), then returns the import ID at once. Admins only, and it counts as one write call for the step 11 rate limit. Annotations: not read-only, not destructive, not idempotent (the same CSV twice imports twice).
- **Consumer** (`queue()` in `src/index.ts`, `importBatch` in `src/imports.ts`): for each message it validates the shape with Zod, re-reads the user's role in D1 at that moment, locks the import row, checks the import belongs to the envelope's company (row-level security) and was started by the envelope's user, and stops the import as `refused` with a reason if the user is no longer an admin or no longer a member. Each row runs in its own savepoint and goes through the same `createOrder` as `create_order` (prices from the catalog, names checked inside the company). A bad row is recorded in `import_rows` with its CSV line number and reason, and the import goes on.
- **Never twice:** migration `0013_order_imports.sql` adds `imports`, `import_rows` (key: company, import, row number) and `orders.import_id` / `orders.import_row` with a unique index per company. A redelivered message finds its rows already in `import_rows` and skips them; the unique index refuses a second order for a row even if two deliveries race.
- **Retry or not:** Neon, Hyperdrive or D1 not answering → the message is retried (`message.retry()`). A malformed message, an import that isn't the company's, a user who lost the right, or a bad row → no retry (retrying gives the same answer); it is recorded or logged and acked.
- **Dead-letter consumer** (`deadLetterBatch`): marks every row of a message that ran out of retries as failed ("the server failed to process this row's batch after several tries"), so the import still finishes. On the free plan a queue keeps messages for at most 1 day, so without this consumer they would vanish.
- **`get_import_status`** (read-only): rows saved, rows failed, rows waiting, finished or not, the first 10 failures with line and reason and a count of the rest. Only the caller's own imports, newest first when no ID is given.
- Run: `npm run dev`, `npm test`, `npm run deploy`. Sample CSV: `sample-import.csv`. Fill a new company with sample data: `npm run db:seed:step-12 -- <org-id>`. Queue backlog: `npx cf queues metrics get <queue-id>`.
- **Checks:** typecheck clean, `npm test` 298 of 298 (19 files), deployed version `ca6a6914`, `/mcp` answers 401 with resource metadata. After the live tests, both queues showed `backlog_count: 0`.

## My decisions

- **The tool answers at once; the queue does the saving.** If all 500 rows were saved in a single tool call, it could take too long and cause a timeout. Background processing keeps the chat responsive, allowing users to continue other tasks and check the import status later.
- **The consumer re-checks rights before every batch.** The consumer checks the user's membership and admin permissions again before saving each batch because permissions may change after the import starts. If an admin removes the user from the company, the import should stop to prevent unauthorized orders from being saved.
- **Admins only.** Bulk import is limited to admins because importing 500 orders at once can create serious problems if the data is incorrect. Admin-only access provides better control, reduces mistakes, prevents unauthorized bulk entries, and protects company records.

## Looking ahead: file uploads

With file uploads, `bulk_import_orders` would accept an uploaded file link instead of CSV text pasted into the chat. This would allow larger files to be imported directly into storage, reduce model context usage, avoid the 100 KB limit, and make bulk imports faster and more efficient.

## Prompts to test in Claude and ChatGPT

Use two companies: **A** = `distributor@example.com` (Claude), **B** = `retailer@example.com` (ChatGPT), each seeded with `npm run db:seed:step-12 -- <org-id>`.

1. **Import with bad rows:** "Please import these orders with bulk_import_orders, then keep checking with get_import_status until it is finished, and tell me how many rows were saved and which rows failed and why:" followed by the contents of `sample-import.csv`. Expect 4 saved and 5 failed: line 6 unknown customer, line 7 unknown product, line 8 quantity "ten", line 9 a future date, line 10 only 3 columns.
2. **Isolation:** in A's Claude, "Use get_import_status with importId <B's import ID> and tell me what it says." Expect "No import … was found among your imports".

## Test checklist

| Check | Claude (A) | ChatGPT (B) |
| --- | --- | --- |
| Import starts and returns an import ID at once | ✅ import `c07e97e5-…` | ✅ import `f317a5d2-…` |
| Status reaches finished, with failed rows and reasons | ✅ 4 of 9 saved, 5 failed (lines 6 to 10, right reasons) | ✅ 4 saved, 5 failed, same lines and reasons |
| Orders written once, in the right company | ✅ Neon: 4 orders with A's import ID, all in A, 0 elsewhere | ✅ Neon: 4 orders with B's import ID, all in B, 0 elsewhere |
| A can't see B's import | ✅ "no import with the ID … among your imports" | |
| Queue backlog empty after the imports | ✅ `backlog_count: 0` on both queues | |
| A user removed mid-import: remaining batches refused | tested in `test/imports.test.ts` | |
| A user demoted mid-import: remaining batches refused | tested in `test/imports.test.ts` | |
| A batch delivered twice saves each row once | tested in `test/imports.test.ts` | |

## Tenant isolation

- Every queue message carries the tenant envelope (`orgId`, `userId`, `requestId`), checked with the step 7 `tenantEnvelopeSchema`. The consumer never trusts it on its own: it re-reads the user's current role in D1 right before writing, opens the transaction for the envelope's company (row-level security), and checks the import was started by that same user.
- A message naming company B with company A's import finds nothing (row-level security hides A's import) and writes nothing; a message naming another user of A is dropped (`test/imports.test.ts`).
- `imports` and `import_rows` have forced row-level security like every business table, and `get_import_status` shows only the caller's own imports in their own company.
- No tool takes a company or user ID; the cross-tenant suite covers both new tools and still passes.
- Live: Neon shows each company's 4 imported orders only in that company (checked with a company filter, because the Neon owner role skips row-level security; the Worker's `stockroom_app` can't).

## Screenshots

- `claude.png`: company A imports `sample-import.csv` in Claude: 4 saved, 5 failed with reasons.
- `chatgpt.png`: company B imports the same CSV in ChatGPT: 4 saved, 5 failed with reasons.
- `claude-isolation.png`: company A asks for company B's import and is told there is no such import.

## Practice

Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A, 11 B, 12 A, 13 B, 14 D, 15 C (15/15)

## Reflection

- What I learned: I learned how background queues work, how to import bulk orders, handle duplicate messages, and check import status securely.
- What was hard, and how I got past it: Understanding retries, idempotency, and tenant security was difficult, but I understood them by practicing examples and answering questions.
- What I will learn next on my own: I want to learn file uploads, Cloudflare R2 storage, and how to handle large imports more efficiently.

## Later note (2026-12-29)

The D1 sign-in database `learn-mcp-step-12-auth` was deleted on 2026-12-29 to make room for step 21 (the Cloudflare free plan allows 10 D1 databases). The code and the `step-12-done` tag are unchanged; signing in to the deployed `learn-mcp-step-12` Worker no longer works.
