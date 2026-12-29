# VERIFICATION.md: Stockroom Inventory evidence package

What Stockroom Inventory was checked against, at the four levels of `docs/agentic-app-verification.md`. The evaluation and the browser check ran on **staging**. The oracle ran on **production** right after the first release, on freshly seeded companies, because the evaluation had already changed staging's stock.

Test users only: distributor@example.com (company A) and retailer@example.com (company B). Nimra types every password herself; no agent ever types one.

## The four levels

| Level | What was checked | How | Result | Evidence |
| --- | --- | --- | --- | --- |
| 1. Source code | Type check (server and widgets) and `ARCHITECTURE.md` rules A1 to A7 | `npm run typecheck`; `bash scripts/check-architecture.sh`; also in CI | Clean; A1 to A7 hold (2026-12-29) | `.github/workflows/step-21.yml` |
| 2. Automated tests | All suites in the Workers runtime: inventory, purchase orders and the Workflow, imports and the queue, skills, widgets, security, confirmations, injection, rate limits, the contract snapshot of all 23 tools, and the cross-tenant suites | `npm test` | 20 files, 265 tests pass (2026-12-29) | `test/`, CI |
| 2b. Evaluation | 25 realistic prompts: does the model pick the right tool and screen and answer from it, in Claude and ChatGPT | By hand, each call checked in the staging audit log | ChatGPT (B): 24 of 25. Claude (A): P01 to P16 pass, P17 to P25 still to run (claude.ai's free messages ran out) |  `evals/` |
| 3. Running app in a browser | The widgets show the right figures | Nimra drove claude.ai (A) and ChatGPT (B) herself during the evaluation; no browser agent was used | The stock tables show the right figures: ChatGPT's low-stock table for B (Milk 30, Bread 12, Flour 8, value Rs 20,860) equals the oracle's O2 and O3 |  `verification/browser/` |
| 4. Business answers against an oracle | Tool results equal answers worked out without the server's code | Nimra worked out O1 to O5 by hand from the seed data; `npm run verify:oracle` called the production tools as both test users and compared | 5 of 5 as expected (2026-12-29): O1 to O5 match, X1 shows company A none of B's products, and the planted wrong answer P1 was caught |  `verification/oracle.md`, `verification/oracle-results.md` |

## What failed, and what changed

- **ChatGPT P20 (CSV import) failed first.** ChatGPT applied the good rows one by one with `record_stock_movement` and skipped `import_stock_csv`, so the confirmation and the per-row report were skipped. I changed two tool descriptions: `record_stock_movement` now says to use `import_stock_csv` for a CSV or a list of rows, and `import_stock_csv` now says to send the CSV exactly as given, bad rows included. I updated the contract snapshot (265 tests pass), redeployed staging (version 2c0871f6) and reran P20 in a new chat: it passed.
- **ChatGPT P10 still fails by the rule.** Asked to show the PO it had just created, ChatGPT answered from the card `create_purchase_order` had returned instead of calling `get_purchase_order`. The answer was right, and the description already says to call it every time, so I left the code as it is and recorded this as a known limit of the model.
- **The oracle found no mismatch.**

## What this does not prove

- The oracle covers five answers for one company's starting data. It does not check the PO Workflow's timing, imports or what changes after writes. The automated tests and the evaluation cover those.
- Level 3 was Nimra's own eyes on the widgets, not a browser agent. A widget showing a wrong figure that the text answer got right would only be caught if she noticed it.
- The evaluation is one run per prompt per client. A model can choose differently on another day (P10 shows this).

## How to rerun

```
npm run typecheck
bash scripts/check-architecture.sh
npm test
npm run verify:oracle   # needs VERIFY_TOKEN_A and VERIFY_TOKEN_B in .dev.vars
```
