#!/usr/bin/env bash
# Step 19 eval helper: every tool call in the last N minutes from the audit log, in time
# order, with the panels and period of each show_dashboard call (its "dashboard" line).
#   bash scripts/eval-log.sh [minutes]
# Lines hold the tool, outcome, company and client only: never arguments, names or figures.
set -euo pipefail
cd "$(dirname "$0")/.."
CF=./node_modules/.bin/cf
WORKER=${WORKER:-learn-mcp-step-19}
NOW=$(node -e "console.log(Date.now())")
FROM=$((NOW - ${1:-30} * 60000))
FILTER="[{\"key\":\"\$workers.scriptName\",\"operation\":\"eq\",\"type\":\"string\",\"value\":\"$WORKER\"},{\"key\":\"event\",\"operation\":\"in\",\"type\":\"string\",\"value\":\"audit,dashboard\"}]"
$CF o11y telemetry query --query-id s19-eval --view events --limit 1000 \
  --timeframe-from "$FROM" --timeframe-to "$NOW" --parameters-filters "$FILTER" |
node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    const events = (JSON.parse(s).events?.events ?? []).map(e => e.source ?? {}).filter(e => e.event);
    const panels = new Map(events.filter(e => e.event === "dashboard").map(e => [e.requestId, e]));
    const audits = events.filter(e => e.event === "audit").sort((a, b) => a.at.localeCompare(b.at));
    if (!audits.length) { console.log("No tool calls in that time."); return; }
    for (const a of audits) {
      const d = panels.get(a.requestId);
      const extra = d ? `  period=${d.period} panels=${d.panels.join(",")}` : "";
      console.log(`${a.at.slice(11, 19)}  ${String(a.orgId).slice(0, 8)}  ${a.tool.padEnd(24)} ${a.outcome}${extra}`);
    }
  });'
