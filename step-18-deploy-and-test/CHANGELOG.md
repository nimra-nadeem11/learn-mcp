# Changelog

## 0.18.0 (2026-12-27)

First production release of the Stockroom sales server.

### Added

- Staging and production modes in `cloudflare.config.ts`, each with its own Worker, D1, KV, Hyperdrive configs, queues, Workflow, rate limits and secrets.
- A CI pipeline (`.github/workflows/step-18.yml`): typecheck, tests and architecture check, then a staging deploy with a smoke test, then the eval release gate, then a production deploy that needs Nimra's approval.
- `scripts/smoke.sh`, `scripts/check-release-gate.ts` and the release gate file `evals/release-gate.json`.
- `TEST-PLAN.md`, the cross-client test plan, and its staging results in `release/staging-run-0.18.0.md`.

### Known issues

- The chart widget is slightly taller than its frame, so Claude and ChatGPT show scroll arrows.
- ChatGPT sometimes picks the chart tool instead of `generate_sales_report` for "build a sales report"; naming the approval tool works.
- In claude.ai and ChatGPT, confirmations use the two-call fallback, so the first call shows as failed. ChatGPT also adds its own confirmation, so the user says yes twice.
