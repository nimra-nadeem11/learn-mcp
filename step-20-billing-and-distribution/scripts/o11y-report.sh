#!/usr/bin/env bash
# Prints metrics and traces for the deployed step-20 Worker from Workers Observability.
#   bash scripts/o11y-report.sh [minutes]          calls, errors and duration per tool, then the latest /mcp traces
#   bash scripts/o11y-report.sh trace <traceId>    the spans and log lines of one trace
# Needs `npx cf login` on this machine. It reads only the audit lines (event = "audit"),
# which carry the tool, outcome, error type, duration and company, never arguments or secrets.
# Cannot show: anything older than Workers Logs keeps, or a trace dropped by sampling.
set -euo pipefail
cd "$(dirname "$0")/.."
CF=./node_modules/.bin/cf
# WORKER picks the environment: WORKER=learn-mcp-step-20-staging bash scripts/o11y-report.sh
WORKER=${WORKER:-learn-mcp-step-20}
NOW=$(node -e "console.log(Date.now())")

if [ "${1:-}" = "trace" ]; then
  [ -n "${2:-}" ] || { echo "usage: $0 trace <traceId>" >&2; exit 2; }
  FROM=$((NOW - 3 * 24 * 3600000))
  $CF o11y telemetry query --query-id s17-trace --view events --limit 100 \
    --timeframe-from "$FROM" --timeframe-to "$NOW" \
    --parameters-filters "[{\"key\":\"\$metadata.traceId\",\"operation\":\"eq\",\"type\":\"string\",\"value\":\"$2\"}]" |
  node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      const events = JSON.parse(s).events?.events ?? [];
      if (!events.length) { console.error("No events for that trace (too old, or sampled out)."); process.exit(1); }
      for (const e of events) {
        const m = e["$metadata"] ?? {}, src = e.source ?? {};
        const what = src.event === "audit" ? `audit ${src.tool} ${src.outcome} ${src.durationMs}ms` : (m.spanName ?? m.message ?? "");
        console.log((m.type ?? "").padEnd(16), what);
      }
    });'
  exit 0
fi

MIN=${1:-60}
FROM=$((NOW - MIN * 60000))
AUDIT="[{\"key\":\"\$workers.scriptName\",\"operation\":\"eq\",\"type\":\"string\",\"value\":\"$WORKER\"},{\"key\":\"event\",\"operation\":\"eq\",\"type\":\"string\",\"value\":\"audit\"}]"

echo "Tool calls in the last $MIN minutes (from the audit log)"
$CF o11y telemetry query --query-id s17-events --view events --limit 1000 \
  --timeframe-from "$FROM" --timeframe-to "$NOW" --parameters-filters "$AUDIT" |
node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    const rows = (JSON.parse(s).events?.events ?? []).map(e => e.source);
    const by = {};
    for (const r of rows) {
      const t = (by[r.tool] ??= { calls: 0, errors: 0, ms: [] });
      t.calls++; if (r.outcome !== "ok") t.errors++; t.ms.push(r.durationMs ?? 0);
    }
    console.log("tool".padEnd(26), "calls".padStart(5), "errors".padStart(6), "avg ms".padStart(7), "max ms".padStart(7));
    for (const [tool, t] of Object.entries(by).sort((a, b) => b[1].calls - a[1].calls)) {
      const avg = Math.round(t.ms.reduce((a, b) => a + b, 0) / t.ms.length);
      console.log(tool.padEnd(26), String(t.calls).padStart(5), String(t.errors).padStart(6), String(avg).padStart(7), String(Math.max(...t.ms)).padStart(7));
    }
    console.log(`total ${rows.length} calls, ${new Set(rows.map(r => r.orgId)).size} companies`);
  });'

echo
echo "Latest /mcp traces"
$CF o11y telemetry query --query-id s17-traces --view traces --limit 10 \
  --timeframe-from "$FROM" --timeframe-to "$NOW" \
  --parameters-filters "[{\"key\":\"\$workers.scriptName\",\"operation\":\"eq\",\"type\":\"string\",\"value\":\"$WORKER\"}]" |
node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    for (const t of JSON.parse(s).traces ?? []) {
      if (t.rootSpanName === "scheduled") continue;
      console.log(new Date(t.traceStartMs).toISOString().slice(11, 19), t.traceId, `${t.traceDurationMs}ms`, `${t.spans} spans`, t.errors.length ? "ERRORS" : "");
    }
    console.log("Show one: bash scripts/o11y-report.sh trace <traceId>");
  });'
