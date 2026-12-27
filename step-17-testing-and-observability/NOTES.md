Live server: https://learn-mcp-step-17.nimra-mcp.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 6 · total 6
Defence video: not recorded; my instructor told me not to make one.

# Step 17 notes: Testing and observability

## What I built and how to run it

- **Tests in the Workers runtime:** Vitest with Cloudflare's Vitest plugin. Adds a contract test (a snapshot of all 30 tools' names, schemas and annotations, `test/contract.test.ts`), unit tests for the helpers and the security tests, on top of the earlier steps' suites, including the cross-tenant suite. 27 files, 395 tests (`maxWorkers: 4`).
- **CI:** `.github/workflows/step-17.yml` runs the typecheck, the architecture check and the tests on every push.
- **Evals:** 30 prompts in `evals/prompts.json`. `npm run evals` (`scripts/run-evals.ts`) is written for the Claude API's MCP connector; I used the manual pass instead (see My decisions). Results: `evals/manual-pass.md`.
- **Logs and traces:** Workers observability on, custom spans (`src/tracing.ts`), and one `audit` line per tool call with tool, outcome, error type, duration and company. `npm run o11y:report` prints a per-tool table and the latest traces. What it showed: `OBSERVABILITY.md`.
- **Architecture as the control:** `ARCHITECTURE.md` (rules A1 to A7) and `scripts/check-architecture.sh`, run in CI.
- **Verification:** `VERIFICATION.md` covers the four levels; my oracle is in `verification/oracle.md`, and `npm run verify:oracle` compares the live tools with it.

Run it: `npm install`, `npm run typecheck`, `bash scripts/check-architecture.sh`, `npm test`, `npm run deploy`, then `npm run verify:oracle` (needs the two test-user tokens in `.dev.vars`, see `.dev.vars.example`).

## Shared resources

Step 17 uses step 13's Neon branch (`step-13`) and its Hyperdrive configs, like steps 14 to 16 (Hyperdrive is at the free plan's 10, D1 at 10). It adds no Neon migration. It has its own D1 (`learn-mcp-step-17-auth`), KV, queues, Workflow and rate-limit namespaces. To make room for the D1, I deleted `learn-mcp-step-07-auth` (noted in step 07's NOTES.md).

## Architecture check: the deliberate failure

I added `import { Client } from "pg";` to the top of `src/draft-tools.ts` (a tool file importing the database driver) and ran the check. It printed `FAIL` for rules A1 and A3 at `src/draft-tools.ts:1` and exited with code 1. I removed the line and it passed again ("rules A1 to A7 hold").

## My decisions

- **Zero-cost manual eval pass instead of the Claude API script.** I chose the manual method because it was free and easy to use. It also helped me check the results myself without spending money on API calls. (Done as in The Quratulain Zero-Cost AI Workflow: all 30 prompts in claude.ai as company A and ChatGPT as company B, first pass and final pass in `evals/manual-pass.md`; `npm run evals` is still written.)
- **The 12 oracle questions and the match rule.** I chose 12 questions that covered different situations. I wanted the questions to be clear and the match rule to make checking answers simple and fair. (Totals, one month, every month, top customers and products, one day, an empty month, a customer who doesn't exist, another company's policy, and a quarter; money must match to the paisa, counts exactly, and top lists in the same order.)

## Evals (manual pass)

| Client | First pass | Final |
| --- | --- | --- |
| Claude (company A, distributor@example.com) | 24/30 | 30/30 |
| ChatGPT (company B, retailer@example.com) | 27/30 | 30/30 |

What the first pass found, and what changed (C1 to C6, only descriptions and one prompt; no tool behaviour changed):

- **Overlapping descriptions:** both clients used `search_sales_policy` for "what counts as a large order", which is a company setting (C1, C2), and Claude used `update_company_playbook` to set the sales target (C3, C4).
- **State answered from memory:** Claude answered "what's on my order" and "has my import finished" from earlier in the chat instead of calling the tool; ChatGPT did the same for my companies (C5).
- **A wrong prompt:** P09 asked `compare_designs` for something it doesn't compare, so both clients were right not to call it (C6).
- **Other things I noticed:** ChatGPT's memory carried facts between chats, so I turned memory off for the final pass. Confirmations showed as the two-call fallback (no form), and the first call is logged as `tool_error`. In ChatGPT the old app vanished after I disconnected it, so I made a new one, "Stockroom Step 17 Final", for the same URL, and picked it with @ in each chat.

## Verification

12 of 12 oracle cases match over MCP, and the planted wrong case O13 is caught. In the browser (claude.ai as company A), the sales chart, the orders table and the empty result all match the oracle. Details and what this does not prove: `VERIFICATION.md`.

## Tenant isolation

- The cross-tenant suite (`test/tenancy/cross-tenant.test.ts` and the other suites from steps 7 to 16) runs in CI on every push.
- In the oracle, company B asked about discounts and got its own rule (up to 5%), not company A's (11% to 20% needs the sales manager, never above 20%): O10. The planted O13 shows the comparison would fail if a company got the other's rule.
- Every eval and verification call was checked in the audit log for the right company.

## Screenshots

- `claude.png`: the passing CI run (commit 8571f9d), Claude's eval result (24/30 first, 30/30 final, with the final P26 answer as company A) and a trace of get_company_settings.
- `chatgpt.png`: the same CI run, ChatGPT's eval result (27/30 first, 30/30 final, with the final P26 answer as company B) and the same trace (it is a ChatGPT call, company B).
- `observability/ci-run.png`: the CI run on its own.
- `evals/screenshots/`: every final-pass rerun.
- `observability/traces-list.png`, `observability/trace-get_company_settings.png`: a trace in the Cloudflare dashboard.
- `verification/sql/`: my oracle SQL runs; `verification/browser/`: the level 3 widgets.

## Practice

Practice: 1 B, 2 C, 3 B, 4 D, 5 A, 6 D, 7 C, 8 A, 9 B, 10 D, 11 C, 12 A, 13 D, 14 B, 15 C

Marked against the key: 15 of 15 right.

## Reflection

- **What I learned:** I learned how to test AI answers and check if they are correct. I learned why clear questions and rules are important.
- **What was hard, and how I got past it:** Choosing the questions and match rules was a little difficult. I read the requirements carefully and took time to understand what was needed.
- **What I will learn next on my own:** I want to learn more about automated testing, writing better test questions, and checking AI performance.
