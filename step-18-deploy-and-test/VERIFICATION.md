# VERIFICATION.md: release 0.18.0 evidence package

Release gate for the first production release (docs/agentic-app-verification.md). Levels 1 and 2 were rerun on 2026-12-28 on the release code, and levels 3 and 4 were rerun on **staging** (https://learn-mcp-step-18-staging.nimra-mcp.workers.dev/mcp, version `2f28432a-454c-4f1f-872f-cbb13856ed2b`, built by CI from commit `19d67e0`). No server code (`src/`, `widgets/`, `cloudflare.config.ts`, migrations) changed after `19d67e0`; the release commit adds only release documents, evidence and a test timeout, so this evidence holds for it.

Staging test users: distributor@example.com (company A, `Jo6LeH8bCAZ0pZ5gLqMjPFnZtPy6hzKM`) and retailer@example.com (company B, `VjqfwV2eVJ6JscraC0L0MkcHYQSlrPFe`). Nimra typed every password herself, and no agent ever typed one.

## Release 0.18.0: the four levels on staging

| Level | What was checked | How | Result | Evidence |
| --- | --- | --- | --- | --- |
| 1. Source code | Type check and `ARCHITECTURE.md` rules A1 to A7 | `npm run typecheck`; `bash scripts/check-architecture.sh`; also in CI | Clean; A1 to A7 hold | CI (`.github/workflows/step-18.yml`) |
| 2. Automated tests | All suites in the Workers runtime, including the cross-tenant suite and the step 18 modes tests | `npx vitest run` | 28 files, 399 tests pass. The first full run timed out once in the cross-tenant matrix test (about 40 calls, 2 s alone, over vitest's 5 s default on 4 workers); it passed alone and on rerun, and now has a 30 s timeout | `test/`, CI |
| 2b. Cross-client test plan | All 34 T items and H1 to H5, in claude.ai (company A) and ChatGPT (company B) | By hand, each call checked in the staging audit log | Claude 34/34, ChatGPT 34/34 | `TEST-PLAN.md`, `release/staging-run-0.18.0.md`, `evals/release-gate.json` |
| 3. Running app in a browser | The widgets show the right figures | Nimra drove Chrome on claude.ai as company A with the staging connector | 3 of 3 match the oracle (B1, B2, B3) | `verification/browser/staging-0.18.0/` |
| 4. Business answers against an oracle | Tool results equal answers worked out without the server code | Nimra ran `verification/oracle-staging.sql` on the staging database: every answer equals `oracle.json`, so it was used unchanged. Then `npm run verify:oracle` against staging as both test users | 12 of 12 match; the planted O13 is caught | `verification/oracle-staging.sql`, `verification/sql/staging-*.png`, `verification/oracle-results.md` |

**What this does not prove (release 0.18.0).** Level 3 was Claude only. The oracle numbers equal step 17's because staging got the same seed and the same test orders, so they don't show that staging and production are different databases (the separate D1, Hyperdrive and Neon database in `cloudflare.config.ts`, and the smoke test's audience check, show that). Production itself is checked by the smoke test and the ★ items after the deploy, not by the oracle.

---

# Step 17 evidence package (kept for history)

What this step's server was checked against, at the four levels of `docs/agentic-app-verification.md`, on 2026-12-27, deployed version `d38c2325-4023-49d3-82b7-67b836a15aec` at https://learn-mcp-step-17.nimra-mcp.workers.dev/mcp.

Test users only: distributor@example.com (company A, `qJ5DykuYJOqLmNn6EhssIB0ofYjwDaoi`) and retailer@example.com (company B, `nYlqigqGSZflokZpxXMkddkKZQap2Miv`). Nimra typed every password herself, and no agent ever typed one.

## The four levels

| Level | What was checked | How | Result | Evidence |
| --- | --- | --- | --- | --- |
| 1. Source code | The type check, and the boundaries in `ARCHITECTURE.md` (rules A1 to A7) | `npx tsc --noEmit`; `bash scripts/check-architecture.sh`. A planted `import { Client } from "pg"` in `src/draft-tools.ts` failed A1/A3 with exit 1, then was removed | Typecheck clean; A1 to A7 hold | `ARCHITECTURE.md`, `scripts/check-architecture.sh`, CI (`.github/workflows/step-17.yml`) |
| 2. Automated tests | Unit, contract (snapshot of all 30 tools), security, cross-tenant and the earlier steps' suites, in the Workers runtime | `npx vitest run` | 27 files, 395 tests pass | `test/`, CI |
| 2b. Evals | 30 prompts: does the model pick the right tool and answer from it, in Claude and ChatGPT | Manual pass (the zero-cost route), checked in the audit log | First pass: Claude 24/30, ChatGPT 27/30. After changes C1 to C6: 30/30 in both | `evals/manual-pass.md`, `evals/screenshots/` |
| 3. Running app in a browser | The widgets in claude.ai show the right figures | Nimra drove Chrome on claude.ai as company A; three questions, each checked in the audit log | 3 of 3 match the oracle (B1 sales chart, B2 orders table, B3 empty result) | `verification/browser/` |
| 4. Business answers against an oracle | The tools' structured results equal answers worked out without the server's code | Nimra wrote down 12 answers from her own SQL runs in the Neon SQL Editor; `npm run verify:oracle` calls the tools over MCP as both test users and compares them under the match rule | 12 of 12 match; the planted wrong case O13 is caught | `verification/oracle.md`, `verification/oracle.sql`, `verification/sql/`, `verification/oracle.json`, `verification/oracle-results.md`, `scripts/verify-oracle.ts` |

Observability (logs, traces, the per-tool table) is in `OBSERVABILITY.md`. It is how the evals and the level 3 and 4 runs were checked: every call's tool, outcome and company is in the audit log.

## What failed, and what changed

- **Evals, first pass.** Both clients picked the wrong tool where descriptions overlapped (for example search_sales_policy instead of get_company_settings for "what counts as a large order"), and Claude answered some state questions from earlier in the chat instead of calling a tool. Changes C1 to C5 made the tool descriptions clearer, and C6 fixed prompt P09, which asked for something no tool does. All failed prompts then passed in new chats (`evals/manual-pass.md`).
- **Oracle, before it was final.** O6 first asked about 31 March, which has no orders, so it moved to 23 March to test a real result. O10 was first meant to show a cross-tenant check with an order number, but both companies hold the same demo orders (even SO-1160), so it was changed to company B's discount policy, which differs from A's (`verification/oracle.md`).
- **Oracle comparison.** Nothing failed: 12 of 12 matched on the first run. As the step asks, one case wrong on purpose (O13: company A expected to get B's discount rule) was added, and the comparison failed it, as it should.
- **No server code changed** because of levels 3 or 4.

## What this does not prove

- **Same demo data in both companies.** Companies A and B have identical orders, so a sales figure can't show whether data crossed tenants: O11 matching only shows B gets the right totals. The cross-tenant proof at level 4 is the policy case (O10, plus the planted O13), and at level 2 the cross-tenant suite.
- **The oracle trusts Nimra's SQL.** Claude drafted `oracle.sql` from the table definitions only, without reading the server's sales code, and Nimra read and ran each query. A mistake shared by the query and the server (for example the same wrong definition of revenue) would not be caught.
- **Level 3 was Claude only, and by hand.** ChatGPT was checked at the eval level, not with the oracle questions in its widgets. The browser console was not opened, so console errors were not recorded. The chart's bar heights were not each compared, only the totals and three months.
- **Live data includes test orders** made in earlier steps. The oracle was taken from the same database at the same time, so they agree, but the figures are not a clean demo set.
- **One point in time.** This was one run of one version. Step 18 reruns levels 3 and 4 before each release.

## How to rerun

```
npm run typecheck
bash scripts/check-architecture.sh
npm test
npm run verify:oracle      # needs VERIFY_TOKEN_A and VERIFY_TOKEN_B in .dev.vars (see .dev.vars.example)
```
