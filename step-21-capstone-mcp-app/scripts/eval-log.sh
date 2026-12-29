#!/usr/bin/env bash
# Eval helper: every tool call in the last N minutes from the audit log, in time order,
# with the company and client, so each prompt of evals/eval-prompts.md can be checked.
#   npm run evals:log -- [minutes]                      production
#   WORKER=learn-mcp-step-21-staging npm run evals:log -- 30   staging
# Lines hold the tool, outcome, company and client only: never arguments, names or figures.
set -euo pipefail
cd "$(dirname "$0")/.."
CF=./node_modules/.bin/cf
WORKER=${WORKER:-learn-mcp-step-21}
NOW=$(node -e "console.log(Date.now())")
FROM=$((NOW - ${1:-30} * 60000))
FILTER="[{\"key\":\"\$workers.scriptName\",\"operation\":\"eq\",\"type\":\"string\",\"value\":\"$WORKER\"},{\"key\":\"event\",\"operation\":\"eq\",\"type\":\"string\",\"value\":\"audit\"}]"
$CF o11y telemetry query --query-id s21-eval --view events --limit 1000 \
  --timeframe-from "$FROM" --timeframe-to "$NOW" --parameters-filters "$FILTER" |
node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    const events = (JSON.parse(s).events?.events ?? []).map(e => e.source ?? {}).filter(e => e.event);
    const audits = events.filter(e => e.event === "audit").sort((a, b) => a.at.localeCompare(b.at));
    if (!audits.length) { console.log("No tool calls in that time."); return; }
    for (const a of audits) {
      console.log(`${a.at.slice(11, 19)}  ${String(a.orgId).slice(0, 8)}  ${a.tool.padEnd(24)} ${a.outcome}  ${a.role}  ${String(a.client ?? "").slice(0, 12)}`);
    }
  });'
