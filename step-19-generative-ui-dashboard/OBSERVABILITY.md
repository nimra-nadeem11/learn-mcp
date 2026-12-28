# OBSERVABILITY.md: where to look when something breaks

The `learn-mcp-step-17` Worker records three kinds of signal, all on Cloudflare's free plan, with no other service:

| Signal | What it is | Where it comes from |
| --- | --- | --- |
| **Logs** | One JSON line per tool call (`"event":"audit"`), plus a line for each failure the server catches | `src/audit.ts`, `src/tool-errors.ts` and the queue, Workflow and event code; Workers Logs keeps them (`observability.logs` in `cloudflare.config.ts`) |
| **Traces** | The path of one request: the `tool` span, then its `db.transaction`, `queue.send` and `workflow.create` spans, then Cloudflare's own spans for fetch, D1, KV and Hyperdrive | `src/tracing.ts` and Cloudflare's automatic instrumentation (`observability.traces`) |
| **Metrics** | Requests, errors, CPU time and duration per Worker, and counts you work out from the logs (calls per tool, errors per tool) | The Workers dashboard, and `cf o11y telemetry query` over the logs |

## What a tool-call line holds, and never holds

```json
{"event":"audit","at":"2026-12-27T10:00:00.000Z","requestId":"…","orgId":"…","userId":"…","role":"admin","client":"…","tool":"list_orders","outcome":"ok","errorType":null,"durationMs":84}
```

- `outcome`: `ok`, `error` (an error the model can read and recover from), `confirmation_asked`, `task_started` or `threw` (a bug or an outage).
- `errorType`: `null` when it worked, `tool_error` for a readable error, otherwise the thrown error's name.
- Never in a log line or a span: the tool's arguments or result, customer or product names, emails, CSV rows, the access token, a confirmation token, a connection string or any secret. Database failures log the Postgres error **code** only, never its message, which can quote a row (`src/tool-errors.ts`). `test/unit/helpers.test.ts` and `test/security.test.ts` check this.
- Span attributes are IDs and counts only: `mcp.tool`, `stockroom.org_id`, `db.binding`, `queue.name`, `queue.messages`, `workflow.name`, `error.type`.

## When something breaks

| Symptom | Look here first | Then |
| --- | --- | --- |
| A user says a tool "failed" | Logs: `event = audit`, their `orgId`, the `tool`; read `outcome` and `errorType` | Take its `requestId` to the trace: which span failed, and how long each took |
| Everything is slow | Traces: sort by duration, see whether `db.transaction` (Neon through Hyperdrive) or a fetch is the long span | Workers metrics for CPU time; the Neon console for the database |
| `threw` lines appear | Logs: `outcome = threw` grouped by `tool` and `errorType` | The `tool_database_error` line with the same `requestId` gives the Postgres code |
| An import never finishes | Logs: `import_queue_send_failed`, `import_*` lines; the queue's dashboard page for backlog and the dead-letter queue | `get_import_status` shows which rows failed and why |
| A report is stuck | Logs: `report_start_failed`; the Workflow instance in the dashboard (Workers, Workflows) shows each step and its retries | `get_report_status` in a client |
| Events don't arrive | Logs: `events_retry`, dead-letter lines | The outbox sweeper runs every 5 minutes, so a lost send is retried |
| 401 or 403 at `/mcp` | Logs at the fetch level (Workers Logs invocation logs) | The token's scopes, or the user's membership in D1 (`SECURITY.md`) |

## Commands

Claude runs these for you; approve each one and ask what it does (`docs/cloudflare-cli-with-your-agent.md`).

```bash
# Live logs while you try a tool in Claude or ChatGPT
npx cf observability tail --worker learn-mcp-step-17

# Calls, errors and duration per tool, then the latest /mcp traces (last 60 minutes)
npm run o11y:report -- 60

# The spans and log lines of one trace
npm run o11y:report -- trace <traceId>
```

In the dashboard: **Workers & Pages → learn-mcp-step-17 → Observability** for logs, traces and metrics.

## What it showed on 2026-12-27

After the final eval pass, `npm run o11y:report -- 90` counted 58 tool calls from 2 companies, with errors only where a confirmation was asked for (`clear_draft`, `update_company_settings`, `approve_report`). The trace of ChatGPT's `get_company_settings` call (company B, 08:03:55 UTC, 1,140 ms) had 10 spans: the `POST /mcp` request, the D1 session lookup (`d1_first`, `d1_all`), the rate limit (`ratelimit_run`), our `tool` span, our `db.transaction` span with its Hyperdrive `connect`, and the KV cache read and write (`kv_get`, `kv_put`), plus its audit line. In the dashboard waterfall (`observability/trace-get_company_settings.png`, list in `observability/traces-list.png`) the request took 1.14 s: the sign-in and role check in D1 took about 260 ms, our `tool` span 701 ms, and inside it the KV read 182 ms, the tenant transaction 174 ms (almost all of it the Hyperdrive connect) and the KV write 345 ms. So the slowest part of this call is the cache write, not the database.

## What this does not show

- What the model did on the client side (which tool it considered, what it told the user). The evals in `evals/` cover tool choice.
- Anything older than Workers Logs keeps on the free plan (a few days), and traces are sampled when traffic is high.
- Neon's own slow-query view: use the Neon console for that.
