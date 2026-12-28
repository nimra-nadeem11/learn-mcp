# Production run, release 0.18.0 (2026-12-28)

**Deploy:** by hand (first production deploy), approved by Nimra in chat. `npm run build:production`, then `cf deploy --prebuilt --secrets-file <scratch file>` with new production values for BETTER_AUTH_SECRET and REQUEST_STATE_SECRET (not staging's); the file was deleted straight after. Version `b120857d-bbbf-498a-aa85-02cdf76da0a9` at https://learn-mcp-step-18.nimra-mcp.workers.dev/mcp. Same code as staging (commit `19d67e0`; nothing under `src/`, `widgets/` or `cloudflare.config.ts` changed since).

**Smoke test:** `bash scripts/smoke.sh https://learn-mcp-step-18.nimra-mcp.workers.dev`: SMOKE PASSED (signing keys present, /mcp answers 401 with this environment's challenge, metadata names production's /mcp).

**Test users:** new accounts in production's own D1 (production started empty): distributor@example.com, company A `oudkRh4nbVXyXzbdLR4ELYlkC38oMt42`, and retailer@example.com, company B `uwmJ7MxmW9jy2bJEkxTmTYit8Znpe6RJ`. Both were seeded (`db:seed:step-18`) and their policies embedded (`embed:step-18`). Nimra typed every password herself. Every call below was checked in production's audit log (tool, outcome, company).

## claude.ai, company A (connector "Stockroom Step 18 Production (Nimra)")

| ID | Tool in the audit log | Result |
| --- | --- | --- |
| T25 | list_my_companies | PASS |
| T01 | list_orders (orders table) | PASS |
| T04 | get_sales_summary (sales chart): 158 orders, PKR 5,533,930 | PASS, `claude.png` |
| T07 | answer_business_question | PASS |
| T23 | search_sales_policy | PASS |
| T11 | open_order_form (order form, not submitted) | PASS |
| T10 | create_order | PASS |
| T19 | generate_sales_report, then approve_report asked to confirm (two-call fallback) | PASS |
| T20 | get_report_status | PASS |
| T30 | remove_member: confirmation shown, Nimra declined, no second call, nothing changed | PASS |
| T34 | add_policy_document: first call asks to confirm, second call after yes saves | PASS |

158 orders, not staging's 162: production is a fresh company with only the demo data, while staging also holds 4 orders made during its test run.

## ChatGPT, company B (app "Stockroom Step 18 Production (Nimra)")

| ID | Tool in the audit log | Result |
| --- | --- | --- |
| T04 | get_sales_summary (sales chart): 158 orders, PKR 5,533,930, same demo data | PASS, `chatgpt.png` |
| H3 | search_sales_policy for "Is our warehouse closed on 14 August?": no matching rule, so ChatGPT abstained. Warehouse hours exists only in company A (added in T34 above) | PASS |

On the first try of H3, ChatGPT answered from a web search (Pakistan's Independence Day) and called no tool. Named the app, it called search_sales_policy. The same tool-choice finding as on staging.

H4 (sign-in goes to production's own URL): PASS in both clients. To connect ChatGPT as company B, the production site's cookies had to be cleared first, because Chrome was still signed in there as company A from the claude.ai connect.

## Claude Desktop: not run

Claude Desktop on this computer is signed in to a different Claude account, which does not have Nimra's connector. Its connector list showed only "Stockroom Step 18 Production", which belongs to someone else. One call through that connector answered "Malik Faheem's company", and nothing arrived in Nimra's audit log. That call is not counted. Desktop uses the same connector and server as claude.ai, but it was not tested here.

## Reduced production set

Nimra chose a shorter production pass: the full ★ list in claude.ai, and two items in ChatGPT, because the full 34-item plan had already passed in both clients on staging (`release/staging-run-0.18.0.md`).
