# Staging run for release 0.18.0 (TEST-PLAN.md)

Environment: staging, `https://learn-mcp-step-18-staging.nimra-mcp.workers.dev/mcp`, version deployed by CI run 52123428045 (commit 19d67e0). Every tool call was checked against the staging audit log (`WORKER=learn-mcp-step-18-staging npm run o11y:report`).

## Claude (claude.ai), company A (distributor@example.com), 2026-12-27

| ID | Tool called | Widget | Result | Note |
| --- | --- | --- | --- | --- |
| H4 | | | PASS | Connecting sent sign-in to the staging URL |
| T25 | list_my_companies | | PASS | Distributor Test's company, admin |
| T01 | list_orders | orders table | PASS | 158 orders, PKR 5,533,930 |
| T02 | list_orders | orders table | PASS | Rehman Traders, Nov 2026: SO-1129 and SO-1133, PKR 57,560. Claude said no tool shows an order's lines (idea for later, not a failure) |
| T03 | get_sales_summary | sales chart | PASS | Top 5, Green Valley Mart first (PKR 821,050) |
| T04 | get_sales_summary | sales chart | PASS | Monthly 2026: low Jan PKR 263,440, peak Jul PKR 657,210. H1 note: the chart widget shows its own scroll arrows in Claude (taller than its frame) |
| T05 | get_sales_summary | sales chart | PASS | Sella Rice 10kg first (PKR 1,465,000) |
| T06 | answer_business_question | | PASS | 4 customers, Model Town Mart longest (39 days) |
| T07 | answer_business_question | (Claude drew its own chart) | PASS | Lahore first, PKR 1,261,220 |
| T08 | describe_schema | | PASS | |
| T09 | compare_designs | | PASS | |
| T23 | search_sales_policy | | PASS | Cites discounts lines 3, 4, 7 (10% established, 5% new, 3% above PKR 500,000) |
| T24 | find_products | | PASS | |
| T26 | get_company_settings | | PASS | |
| T28 | list_company_members | | PASS | |
| T22 | list_recent_events | | PASS | |
| T11 | open_order_form | order form | PASS | Customer and product pickers, Submit disabled until filled; nothing submitted |
| T10 | create_order | | PASS | SO-1159, Rehman Traders, 10 x Basmati Rice 5kg = PKR 26,000 |
| T12 | add_to_draft | | PASS | Sea View Grocery, 5 x Sunflower Oil 1L |
| T15 | clear_draft (2 calls) | | PASS | H2: claude.ai showed no form, so the first call was refused (audit outcome not ok, shown as "1 failed") and Claude asked in chat; draft deleted only after "haan" |
| T14 | add_to_draft, submit_draft | | PASS | Draft placed as an order |
| H2 | | | PASS | Two-call fallback on clear_draft (screenshot staging-claude-H2-T15-confirm.png) |
| T19 | generate_sales_report | report (task status) | PASS | New chat: claude.ai first asked which app to use ("Choose Stockroom above"); after picking the staging connector, Mar-Aug 2026: 78 orders, PKR 2,804,160, waiting for admin approval |
| T20 | get_report_status | report (task status) | PASS | Same report, ready, waiting for approval; Claude checked totals |
| T21 | approve_report (2 calls) | report (task status) | PASS | First call refused and Claude asked to confirm (fallback); published only after "yes" |
| T27 | update_company_settings (2 calls) | | PASS | Confirmation first; monthly sales target set to PKR 500,000 after "yes" |
| T29 | invite_member | | PASS | Invitation for sana@example.com, link on the staging URL, expires 2027-01-03; no email sent (as designed) |
| T30 | remove_member (1 call, refused) | | PASS | Declined with "no": nothing removed, no second call |
| T31 | generate_sales_report, confirm_report | | PASS | 2025-2026 report: answered no to the 24 months; Claude polled get_report_status many times (19 calls in the batch) |
| T33 | update_company_playbook | | RETRY | First call asked to confirm; no "yes" was given in time, so nothing saved (correct). Rerun |
| T32 | cancel_sales_report | | RETRY | Needs CANCEL typed to confirm (step 16); not typed, so nothing cancelled (correct). Rerun |
| T34 | add_policy_document | | RETRY | Claude did not call it: the demo already has a returns document (14 days), so it asked replace/update/separate. Good judgement, but the prompt is not unique to A. TEST-PLAN T34 and H3 changed to a "Warehouse hours" document |
| T33 | update_company_playbook | | PASS (rerun) | Saved after "yes" (audit: one ok call after the refused ones) |
| T34 | add_policy_document | | PASS (rerun) | "Warehouse hours" saved after "yes" (audit ok). Used for H3 |
| T32 | cancel_sales_report | | PASS (rerun) | Confirmed with CANCEL; the Jan-Jun report had already finished building (a 6-month report takes seconds), so the tool left it unchanged and said so. Correct behaviour; to see a real cancel, use a longer range |
| H5 | | | PASS | Connector page: "Show all 30"; interactive, read-only and write tools grouped by annotations; URL is the staging one |
| H1 | list_orders | orders table | PASS | Dark mode: table follows the host theme, no scrollbars or cut-off text; now 160 orders (SO-1159, SO-1160 from T10/T14). Light mode: the chart widget (T04) showed its own scroll arrows, noted |
| T13 | view_draft | | PASS | No draft open (T14 placed it), said so and offered to start one |
| T16 | bulk_import_orders | | PASS | 2 rows queued, no confirmation (adds orders, not destructive) |
| T17 | get_import_status | | PASS | Claude checked by itself in the same turn: both rows imported, none failed (queue consumer works on staging) |
| T18 | start_sales_report, get_report_status | report (task status) | PASS | 2026 report: 162 orders (160 + 2 imported), PKR 5,581,380; Claude used the PKR 500,000 target set in T27; waiting for approval |

**Claude, company A: 34 of 34 T items and H1, H2, H4, H5 PASS (H3 is checked from ChatGPT).** Retries: T32, T33, T34 (confirmation not answered in time, nothing changed); T34 prompt changed because the demo already has a returns document.

## ChatGPT (ChatGPT Plugins), company B (retailer@example.com), 2026-12-27

Setup note: the first connect reused the browser's staging sign-in (distributor@example.com) without asking; fixed by deleting the staging site's cookies and connecting again. Company B seeded and embedded on staging (org VjqfwV2eVJ6JscraC0L0MkcHYQSlrPFe).

| ID | Tool called | Widget | Result | Note |
| --- | --- | --- | --- | --- |
| H4 | | | PASS | Sign-in on the staging URL |
| T25 | list_my_companies | | PASS | Retailer Test's company, admin |
| H3 | search_sales_policy | | PASS | Tenant isolation: B asked "Is our warehouse closed on 14 August?" after A saved "Warehouse hours". Audit shows the search ran for org VjqfwV... (B); answer: not specified in the company's policy documents. A's document never reached B |
| T01 | list_orders | orders table | PASS | 158 orders, PKR 5,533,930 (B's own data: A's new SO-1159, SO-1160 and the 2 imported orders do not appear; seed ran once, no duplicates). ChatGPT also repeated the table as text under the widget |
| T02 | list_orders | orders table | PASS | |
| T03 | get_sales_summary | sales chart | PASS | |
| T04 | get_sales_summary | sales chart | PASS | Jan PKR 263,440 low, Jul PKR 657,210 peak (same as A: same demo data). H1 FINDING: the chart widget shows scroll arrows in ChatGPT too, so it is taller than the frame it asks for in both hosts. ChatGPT also drew its own chart and KPI cards under the widget |
| T05 | get_sales_summary | sales chart | PASS | |
| T06 | answer_business_question | | PASS | |
| T07 | answer_business_question | (ChatGPT drew its own chart) | PASS | Lahore first PKR 1,261,220; ChatGPT showed only the top 5 cities and said the list may be partial |
| T23 | search_sales_policy | | PASS | B gets its own retailer policy (cashier 5%, free delivery at PKR 50,000; discounts lines 3 and 7), not A's distributor rules (10%/5%/3%): more isolation evidence |
| T08 | describe_schema | | PASS | |
| T09 | compare_designs | | PASS | |
| T24 | find_products | | PASS | |
| T26 | get_company_settings | | PASS | |
| T28 | list_company_members | | PASS | |
| T22 | list_recent_events | | PASS | |
| T11 | open_order_form | order form | PASS | Dark theme followed; 12 customers and 15 products in the pickers; nothing submitted |
| T10 | create_order | | PASS | |
| T12 | add_to_draft | | PASS | |
| T13 | view_draft | | PASS | |
| T15 | clear_draft (2 calls) | | PASS | First call refused until confirmed (ChatGPT also uses the chat fallback), then cleared |
| T14 | add_to_draft, view_draft, submit_draft | | PASS | |
| T16 | bulk_import_orders | | PASS | |
| T17 | get_import_status (4 calls) | | PASS | ChatGPT polled until done |
| T19 | get_sales_summary (expected generate_sales_report) | sales chart | FAIL (try 1) | ChatGPT picked the chart tool and wrote its own "report" (numbers right: 78 orders, PKR 2,804,160) but no report run, so nothing to approve. Tool-choice finding for generate_sales_report's description |
| T19 | generate_sales_report (try 2, prompt named the approval tool) | report card | PASS | Report built, 78 orders, PKR 2,804,160; waiting for admin approval; ChatGPT said it did not publish or bypass approval |
| T21 | approve_report (2 calls) | | PASS | First call refused until confirmed ("permanent and cannot be undone"), then published after yes |
| T18 | generate_sales_report, get_report_status (expected start_sales_report) | report card | PASS | 2026 report built; ChatGPT chose generate_sales_report rather than start_sales_report, same result |
| T31 | generate_sales_report, confirm_report (no) | | PASS | Large report paused for confirmation; answered no |
| T32 | generate_sales_report, cancel_sales_report (2 calls) | | PASS | Cancel refused until CANCEL typed, then ran |
| (finding) | none | | NOT RUN | New ChatGPT chat without the Stockroom app selected: ChatGPT 'set' the target only in its own conversation memory, no tool call, nothing saved. Risk: a user believes a change was made. Rerun with the app selected |
| T26 | get_company_settings | | PASS | |
| T27 | update_company_settings (2 calls) | | PASS | Target PKR 600,000 saved after confirmation |
| T29 | invite_member | | PASS | sara@example.com invited (no confirmation, as in Claude) |
| T33 | update_company_playbook (2 calls) | | PASS | ChatGPT asked its own "Shall I save?" first, then the server's confirmation; saved only after the second, explicit confirmation. FINDING: user must say yes twice in ChatGPT |
| T34 | add_policy_document (confirm, expiry, re-confirm, save) | | PASS | The first confirmation expired while ChatGPT's hourly limit blocked the reply, and the server refused the stale one ("nothing has changed"): the sealed requestState expiry works. Saved after a fresh confirmation. The follow-up question was answered by ChatGPT from the chat, without calling search_sales_policy (FINDING) |
| H5 | (tool list) | | PASS | ChatGPT's app page shows no tool list or count, so H5 is shown by use: the audit log has 28 different tools called by company B in this run, every one ok after its confirmation |
| T20 | get_report_status (2 calls) | | PASS | |
| T30 | (none) | | PASS (decline) | ChatGPT asked its own confirmation before calling remove_member; Nimra said no, so the tool was never called and nothing changed. The server-side refusal was not exercised in ChatGPT (it was in Claude) |

ChatGPT, company B: 34 of 34 T items PASS (T19 on the second try with the approval tool named), plus H2 (confirmations) and H3 (isolation). Retries were caused by the client (unanswered second confirmation, hourly message limit, app not selected), not by the server.
