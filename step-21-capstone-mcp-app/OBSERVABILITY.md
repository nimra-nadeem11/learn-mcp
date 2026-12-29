# OBSERVABILITY.md: where to look when something breaks

Stockroom Inventory runs as two Workers, `learn-mcp-step-21-staging` and `learn-mcp-step-21` (production). Each records three kinds of signal on Cloudflare's free plan, with no other service:

| Signal | What it is | Where it comes from |
| --- | --- | --- |
| **Logs** | One JSON line per tool call (`"event":"audit"`), plus a line for each failure or background event the server handles | `src/audit.ts`, `src/tool-errors.ts`, `src/imports.ts`, `src/po-workflow.ts`; Workers Logs keeps them (`observability.logs` in `cloudflare.config.ts`) |
| **Traces** | The path of one request: the `tool` span, then its `db.transaction` and `queue.send` spans, then Cloudflare's own spans for fetch, D1, Hyperdrive, rate limits and the Workflow | `src/tracing.ts` and Cloudflare's automatic instrumentation (`observability.traces`) |
| **Metrics** | Requests, errors, CPU time and duration per Worker, and counts worked out from the logs (calls per tool, errors per tool) | The Workers dashboard, and `npm run o11y:report` over the logs |

## What a tool-call line holds, and never holds

```json
{"event":"audit","at":"2026-12-29T10:00:00.000Z","requestId":"…","orgId":"…","userId":"…","role":"admin","client":"…","tool":"approve_purchase_order","outcome":"confirmation_asked","errorType":null,"durationMs":84}
```

- `role`: `admin` (a manager: Better Auth owner or admin) or `member` (staff).
- `outcome`: `ok`, `error` (an error the model can read and recover from), `confirmation_asked`, or `threw` (a bug or an outage).
- Never in a log line or a span: the tool's arguments or result, product, supplier or people's names, emails, CSV rows, notes, the access token, a confirmation token, a connection string or any secret. Database failures log the Postgres error **code** only, never its message, which can quote a row. `test/security.test.ts` (R8, R12) and `test/unit/helpers.test.ts` check this.
- Span attributes are IDs and counts only: `mcp.tool`, `stockroom.org_id`, `db.binding`, `queue.name`, `queue.messages`, `error.type`.

## The background lines

| Line (`event`) | Written by | Means |
| --- | --- | --- |
| `approval_reminder`, `expired` | PO Workflow | A manager was reminded about a waiting PO; a PO waited past the company's approval days and expired |
| `sent`, `delivery_reminder`, `overdue` | PO Workflow | An approved PO was sent; the delivery is due or late |
| `refused` | PO Workflow | The person who submitted or approved lost the right before the next step, so the Workflow stopped and did nothing |
| `po_workflow_start_failed`, `po_nudge_failed` | PO tools | The Workflow couldn't be started or told about an approval; the tool tells the user to try again |
| `import_queue_send_failed`, `import_batch_retry`, `import_message_invalid`, `import_dead_letter_invalid` | CSV import | A batch couldn't be queued, is retried, was malformed, or reached the dead-letter queue |
| `call_rate_limited`, `write_rate_limited`, `write_limit_unavailable` | Rate limits | A user passed the call or write limit; the write limit couldn't be checked, so the write was refused (fail closed) |
| `confirmation_refused`, `tool_database_error`, `tenant_route_error` | Tools | A tampered, expired or foreign confirmation; a Postgres error (code only); a request with no usable tenant |

## When something breaks

| Symptom | Look here first | Then |
| --- | --- | --- |
| A user says a tool "failed" | Logs: `event = audit`, their `orgId`, the `tool`; read `outcome` and `errorType` | Take its `requestId` to the trace: which span failed, and how long each took |
| Everything is slow | Traces: sort by duration; is `db.transaction` (Neon through Hyperdrive) the long span? | Workers metrics for CPU time; the Neon console (a branch waking from scale-to-zero adds about a second) |
| `threw` lines appear | Logs: `outcome = threw`, grouped by `tool` and `errorType` | The `tool_database_error` line with the same `requestId` gives the Postgres code |
| A PO is stuck in "pending approval" | `get_purchase_order` shows its timeline; the Workflow instance in the dashboard (Workers → Workflows → `learn-mcp-step-21-po-approval`) shows each step | `refused` or `expired` lines for that PO |
| An import never finishes | `get_import_status`; logs `import_*`; the queue's dashboard page for backlog and the dead-letter queue | A row's failure reason is in `stock_import_rows` |
| 401 or 403 at `/mcp` | Workers Logs invocation logs | The token's scopes or audience, or the user's membership in D1 (`SECURITY.md`) |

## Commands

Claude runs these; approve each one and ask what it does (`docs/cloudflare-cli-with-your-agent.md`).

```bash
# Live logs while you try a tool in Claude or ChatGPT
npx cf observability tail --worker learn-mcp-step-21

# Calls, errors and duration per tool, then the latest /mcp traces (last 60 minutes)
npm run o11y:report -- 60
WORKER=learn-mcp-step-21-staging npm run o11y:report -- 60

# The spans and log lines of one trace
npm run o11y:report -- trace <traceId>
```

In the dashboard: **Workers & Pages → learn-mcp-step-21 → Observability** for logs, traces and metrics.

## What it showed

From `WORKER=learn-mcp-step-21-staging bash scripts/o11y-report.sh 600`, run on 2026-12-29 after the 25-prompt evaluation in Claude (company A) and ChatGPT (company B):

- **50 tool calls from 2 companies across 18 tools.** The most used were `list_products` (9), `record_stock_movement` (6), and `list_purchase_orders` and `get_import_status` (4 each).
- **3 errors, all expected.** `approve_purchase_order`, `cancel_purchase_order` and `import_stock_csv` each have one. In every case it was the first call of a confirmation, which returns "please confirm" as an error so the model must call again (`SECURITY.md`). No unexpected error.
- **Speed.** Reads take about 0.2 to 1.5 seconds on average. The writes that run the Workflow are the slowest: `submit_purchase_order` averages 4.2 s and `approve_purchase_order` reaches 5.7 s, because they start or signal the approval job before answering. That is acceptable for a chat, and it is the first place to look if users call the app slow.
- **One trace read end to end** (`get_import_status`, 866 ms): the request span, then the rate limit check (`ratelimit_run`), the role check in D1 (`d1_first`, `d1_all`), `connect` and one `db.transaction` to Neon through Hyperdrive, and the `tool` span. There is one audit line, with the company, tool, outcome and duration, and no arguments.

## What this does not show

- What the model did on the client side (which tool it considered, what it told the user). The 25-prompt evaluation covers tool choice.
- Anything older than Workers Logs keeps on the free plan (a few days), and traces are sampled when traffic is high.
- Neon's own slow-query view: use the Neon console for that.
