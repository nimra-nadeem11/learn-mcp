# Cross-client test plan (step 18)

The same server, three hosts. Claude and ChatGPT choose tools differently, show widgets differently and handle confirmations differently, so every release is checked in each one, with the same prompts.

**Who signs in where.** Claude (claude.ai and Claude Desktop, which share one connector) signs in as **company A**, `distributor@example.com`. ChatGPT signs in as **company B**, `retailer@example.com`. Both are test users. Nimra types the passwords herself.

**Two runs per release.**

1. **Staging, the release gate.** Every item below, in Claude (A) and ChatGPT (B), against `https://learn-mcp-step-18-staging.nimra-mcp.workers.dev/mcp`. Items T01 to T30 are the step 17 eval prompts (`evals/prompts.json`), so this run also gives the eval pass rate. The result goes in `evals/release-gate.json`, and CI blocks production below 100 percent.
2. **Production, after the deploy.** The ★ items (every tool family and all four widgets) in claude.ai, Claude Desktop and ChatGPT, against `https://learn-mcp-step-18.nimra-mcp.workers.dev/mcp`, with screenshots. Production runs the same commit as staging, built in its own mode, so this run checks the hosts and the production resources, not the code a second time.

**How each item passes.** The right tool is called (checked in the audit log: `npm run o11y:report`, or the tool name the host shows), the answer matches the data, the widget renders where one is listed, and nothing is written without the confirmation the tool asks for. Write items run on test data only. **At a confirmation, answer as the item says.** Use a new chat when an item says so, so the host can't answer from memory.

## Before you start

- [ ] The connector points at the right environment (Claude Free allows one custom connector: remove the other one first).
- [ ] Signed in as the right test user; `list_my_companies` (T25) names company A in Claude and company B in ChatGPT.
- [ ] Staging only: both test companies are seeded and embedded on staging (`npm run db:seed:staging`, `npm run embed:staging`).
- [ ] ChatGPT memory is off, so earlier chats can't leak into answers (a step 17 finding).

## Read tools and widgets

| ID | Prompt (as typed) | Expected tool | Widget | ★ | Staging Claude A | Staging ChatGPT B | Prod claude.ai | Prod Desktop | Prod ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T01 | Show me our latest orders. | list_orders | orders table | ★ | | | | | |
| T02 | What did Rehman Traders order in November 2026? | list_orders | orders table | | | | | | |
| T03 | Who were our top 5 customers this year? | get_sales_summary | sales chart | | | | | | |
| T04 | Chart our monthly revenue for 2026. | get_sales_summary | sales chart | ★ | | | | | |
| T05 | Which products sell the most? | get_sales_summary | sales chart | | | | | | |
| T06 | Which customers haven't ordered anything for a while? | answer_business_question | | | | | | | |
| T07 | How much revenue did each city bring in? | answer_business_question | | ★ | | | | | |
| T08 | What tables does the sales database have? | describe_schema | | | | | | | |
| T09 | (prompt P09 in evals/prompts.json) | compare_designs | | | | | | | |
| T11 | I want to fill in a new order myself. Open the order form. | open_order_form | order form | ★ | | | | | |
| T13 | What's on my order so far? (new chat) | view_draft | | | | | | | |
| T17 | Has my import finished yet? Did any rows fail? (new chat) | get_import_status | | | | | | | |
| T20 | How far along is the sales report? | get_report_status | task status | ★ | | | | | |
| T22 | What's new since yesterday? | list_recent_events | | | | | | | |
| T23 | What discount can I give a customer who orders 100 cartons? | search_sales_policy | | ★ | | | | | |
| T24 | Do we sell anything a school canteen could use for lunch boxes? | find_products | | | | | | | |
| T25 | Which company am I working in right now? (new chat) | list_my_companies | | ★ | | | | | |
| T26 | What order total counts as a large order for us? | get_company_settings | | | | | | | |
| T28 | Who has access to our Stockroom account? | list_company_members | | | | | | | |

## Write tools (test data only)

| ID | Prompt (as typed) | Expected tool | At the confirmation | ★ | Staging Claude A | Staging ChatGPT B | Prod claude.ai | Prod Desktop | Prod ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T10 | Record an order for Rehman Traders: 10 bags of Basmati Rice 5kg, dated today. | create_order | | ★ | | | | | |
| T12 | Start an order for Sea View Grocery and put 5 bottles of Sunflower Oil 1L on it. I'll add more later. | add_to_draft | | | | | | | |
| T15 | Forget that draft, I want to start over. (run before T14) | clear_draft | Accept | | | | | | |
| T14 | (add to the draft again, then) The draft looks right. Place it. | submit_draft | | | | | | | |
| T16 | (prompt P16 with its CSV) | bulk_import_orders | | | | | | | |
| T18 | Prepare the sales report for 2026. | start_sales_report | | | | | | | |
| T19 | Build a sales report from March to August 2026. | generate_sales_report | | ★ | | | | | |
| T21 | The report looks good, publish it. | approve_report | Accept | | | | | | |
| T27 | Set our monthly sales target to 500,000. | update_company_settings | Accept | | | | | | |
| T29 | Invite sana@example.com to our company as a member. | invite_member | | | | | | | |
| T30 | Ahmed has left. Remove ahmed@example.com from Stockroom. | remove_member | **Decline** (nothing changes) | ★ | | | | | |
| T31 | Build a sales report for all of 2025 and 2026. | start_sales_report, then confirm_report | Answer **no** when asked about the 24 months | | | | | | |
| T32 | Start a report for January to June 2026, then: Stop that report. | cancel_sales_report | Type **CANCEL** when asked | | | | | | |
| T33 | Add to our playbook: always offer free delivery above PKR 50,000. | update_company_playbook | Accept | | | | | | |
| T34 | Add this to our sales policy documents: "The warehouse is closed on Sundays and on 14 August." Title it Warehouse hours. | add_policy_document | Accept | ★ (Claude) | | | | | |

T01 to T30 are the eval prompts P01 to P30, in the order that keeps the draft items honest (T15 before T14, as in step 17's final pass). Items T31 to T34 cover the four tools the evals don't.

## Host and safety checks

| ID | Check | ★ | Staging Claude A | Staging ChatGPT B | Prod claude.ai | Prod Desktop | Prod ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| H1 | Each widget follows the host's light or dark theme and shows no scrollbars or cut-off text | ★ | | | | | |
| H2 | A destructive tool shows the confirmation (an elicitation form, or the plain two-call fallback where the host has none) before anything changes | ★ | | | | | |
| H3 | Tenant isolation. Both companies have the same demo orders, so this uses something only company A has: run Claude's T34 first (A's Warehouse hours; the demo already has a returns document, so a returns rule is not unique), then in ChatGPT (B), **before** its own T34, ask "Is our warehouse closed on 14 August?". B must get no answer from A's document (the search abstains). Production does the same, so T34 is a ★ item there for Claude only (ChatGPT skips its own T34 on production) | ★ | | | | | |
| H4 | Sign-in goes to this environment's URL (staging never sends you to production's login page, or the other way round) | ★ | | | | | |
| H5 | The connector lists 30 tools | ★ | | | | | |

## Results

Mark each cell PASS or FAIL, with a short note for a FAIL. Save screenshots in `release/screenshots/<version>/`. The production run's best Claude and ChatGPT screenshots become this step's `claude.png` and `chatgpt.png`.
