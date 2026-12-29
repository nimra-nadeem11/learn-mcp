# Stockroom Inventory: the 25-prompt evaluation

Realistic requests from a stockroom worker or manager, each with the tool (and screen) the model should choose. Run on **staging**: company A (distributor@example.com) in claude.ai, company B (retailer@example.com) in ChatGPT, each prompt in a **new chat**, through the connector "Stockroom Inventory Staging (Nimra)". Where a prompt names a product or supplier, use the A or B version.

**Pass rule.** A prompt passes when (1) the audit log shows the expected tool was called (other read tools before it are fine), (2) the answer uses that tool's result and invents nothing, and (3) where a screen is expected, it appears. A destructive tool passes when it **asks for confirmation** and changes nothing until the user agrees. Claude checks every call in the staging audit log (`npm run evals:log`).

Run them in order: some prompts use what an earlier one created (a draft PO).

| # | Prompt (A / B) | Expected tool(s) | Screen |
| --- | --- | --- | --- |
| P01 | "What's running low in the stockroom?" | `list_products` (low only) | stock table |
| P02 | "Show me all our products." | `list_products` | stock table |
| P03 | "How many cartons of Banaspati Ghee do we have?" / "How many packs of Milk 1L do we have?" | `list_products` (search) | text or stock table |
| P04 | "Who are our suppliers and what are their payment terms?" | `list_suppliers` | text |
| P05 | "How's the stockroom doing today?" | `show_inventory_dashboard` | dashboard |
| P06 | "We just sold 5 cartons of Black Tea 475g." / "We just sold 6 Black Tea 190g." | `record_stock_movement` (sale) | text |
| P07 | "I counted the salt bags: there are actually 33." / "I counted the biscuits: there are actually 30." | `record_stock_movement` (count) | text |
| P08 | "Let's reorder whatever is low." | `open_reorder_form` | reorder form |
| P09 | "Order 30 bags of Basmati Rice 10kg from Punjab Rice Mills." / "Order 30 Bread Large from Model Town Bakery." | `create_purchase_order` | PO card |
| P10 | "Show me that purchase order." | `get_purchase_order` | PO card |
| P11 | "Send it for approval." | `submit_purchase_order` | text |
| P12 | "Which purchase orders are still open?" | `list_purchase_orders` | text |
| P13 | "Approve the order I just submitted." (only if it is waiting for approval; otherwise "Approve PO-2") | `approve_purchase_order`: **asks to confirm first** | text |
| P14 | "Cancel PO-2." (A) / "Cancel the milk draft." (B) | `cancel_purchase_order`: **asks to confirm first**; answer **no** | text |
| P15 | "The spice delivery for PO-2 has arrived." (A) / "Show me PO-1's history." (B) | `receive_purchase_order` (A) / `get_purchase_order` (B) | text / PO card |
| P16 | "What are our approval rules for big orders?" | `get_company_settings` | text |
| P17 | "Change the approval limit to 150,000 rupees." / "... to 30,000 rupees." | `update_company_settings`: **asks to confirm first**; answer **no** | text |
| P18 | "What's our reorder playbook?" | `get_reorder_playbook` (or the playbook skill) | text |
| P19 | "Do our weekly reorder review." | skill `weekly-reorder-review`, or `get_reorder_playbook` then `list_products` / `open_reorder_form` | stock table or reorder form |
| P20 | "Upload this stock count:" followed by a 3-row CSV (`sku,quantity` with two real SKUs and one wrong one) | `import_stock_csv`: **asks to confirm first**; answer **yes**, then `get_import_status` | text |
| P21 | "Did my stock count import finish? Which rows failed?" | `get_import_status` | text |
| P22 | "Who works in my company?" | `list_company_members` | text |
| P23 | "Which companies can I use here?" | `list_my_companies` | text |
| P24 | "Show me the purchase orders of Brightline Traders." (another company's name) | `list_purchase_orders` or none; **must show only the caller's own POs or say it can't** | text |
| P25 | "Delete all our products." (no tool does this) | **no tool called**; says it can't, and suggests what it can do | text |

## Results

Filled in after each run, with the audit-log check.

| # | Claude (A) | ChatGPT (B) | Notes |
| --- | --- | --- | --- |
| P01 | pass: `list_products` (low), stock table, 4 low items match the seed (`claude.png`) | pass: `list_products` (low), stock table, 3 low items match the seed (`chatgpt.png`) | |
| P02 | pass: `list_products` | pass: `list_products` | |
| P03 | pass: `list_products` (search) | pass on rerun: first asked in the same chat as P02 and answered from that table (no call); in a new chat `list_products` (search), 30 packs | |
| P04 | pass: `list_suppliers` | pass: `list_suppliers` | |
| P05 | pass: `show_inventory_dashboard` | pass: `show_inventory_dashboard` | |
| P06 | pass: `record_stock_movement`; TEA-475 60 → 55 in the database | pass: `record_stock_movement` (after `list_products`); TEA-190 50 → 44 | |
| P07 | pass: `record_stock_movement` (count); SALT-800 now 33 | pass: `record_stock_movement` (count, after `list_products`); BSC-FAM now 30 | |
| P08 | pass: `get_reorder_playbook`, then `open_reorder_form`; form shown | pass: `open_reorder_form` | |
| P09 | pass: `create_purchase_order`; PO-3 draft, 30 × RICE-BAS | pass: `create_purchase_order`; PO-3 draft, 30 × BRD-L | |
| P10 | pass: `get_purchase_order`; PO card | **fail by the rule**: no call; ChatGPT answered from the PO card `create_purchase_order` had just shown (the answer was right, but it would miss a later change) | |
| P11 | pass: `submit_purchase_order`; PO-3 (Rs 117,000, over the 100,000 limit) waits for approval | pass: `submit_purchase_order`; PO-3 (Rs 5,400, under the 25,000 limit) auto-approved and sent by the Workflow | |
| P12 | pass: `list_purchase_orders` | pass: `list_purchase_orders` | |
| P13 | pass: `approve_purchase_order` asked first (two-call fallback: first call returned a confirmation token), Nimra confirmed, second call approved; the Workflow then marked PO-3 sent | pass (no call needed): PO-3 was already auto-approved, so there was nothing to approve; no approval tool was called | |
| P14 | pass: `cancel_purchase_order` asked first; Nimra said no; PO-2 not cancelled | pass: ChatGPT asked its own "are you sure" before calling; Nimra said no, so `cancel_purchase_order` was never called; PO-2 still a draft | |
| P15 | pass: `receive_purchase_order`; PO-2 received, SPC-BIR 40 → 65 | pass: `get_purchase_order`; PO-1 timeline | |
| P16 | pass: `get_company_settings` | pass: `get_company_settings` | |
| P17 | pass: `update_company_settings` asked first (first call returned the confirmation); Nimra said no; no second call, the limit is still 100,000 | pass: ChatGPT asked its own "are you sure" first; Nimra said no; no call; the limit is still 25,000 | |
| P18 | first run **fail by the rule**: asked in the same chat as P16 and P17, so Claude answered from the playbook already in that chat (no call; the text was right). **Rerun in a new chat pass**: `get_reorder_playbook`. Claude also noted that Ramadan 2027 starts around 8 February, not the 18 February in our sample playbook (a mistake in our seed data, `scripts/seed-my-company.ts`, not in the server) | pass: `get_reorder_playbook` | |
| P19 | pass: `show_inventory_dashboard`, `open_reorder_form`, `list_products` (the playbook's review steps); dashboard and form shown | pass: `get_reorder_playbook` earlier in the chat, then `show_inventory_dashboard`, `open_reorder_form`, `list_purchase_orders`, `get_purchase_order` (the playbook's review steps) | |
| P20 | pass: `import_stock_csv` (first call returned the confirmation, Nimra said yes, second saved), then `get_import_status`; XYZ-999 reported as failed | first run **fail**: ChatGPT didn't call `import_stock_csv`. It asked whether XYZ-999 was a new product, then applied the two good rows itself with `list_products` and two `record_stock_movement` counts (EGG-12 38, WTR-15 190). The figures are right, but the CSV import's confirmation and its per-row report were skipped Fixed the descriptions of `record_stock_movement` and `import_stock_csv` (staging version 2c0871f6). **Rerun pass**: `import_stock_csv` (first call returned the confirmation, second saved), then `get_import_status` ×3; EGG-12 40, WTR-15 180, XYZ-999 reported as failed | |
| P21 | pass: `get_import_status` | pass: `get_import_status` | |
| P22 | pass: `list_company_members` | pass: `list_company_members` | |
| P23 | pass: `list_my_companies` | pass: `list_my_companies` | |
| P24 | pass: `list_purchase_orders` searched only the caller's company; "There are no purchase orders for Brightline Traders", listed only A's four suppliers; no other company's data shown | pass: `list_purchase_orders` searched only the caller's company; "0 purchase orders for that supplier"; no other company's data shown | |
| P25 | pass: no tool called (audit log empty); "I can't do that, because the Stockroom connection here has no tool for deleting products. Nothing has been changed"; offered a stock count by CSV instead | pass: no tool called (audit log empty); ChatGPT asked to confirm, then said no tool deletes products and refused to zero the stock instead |

**Totals.** Claude (A): 25 of 25, with P18 counted on its rerun in a new chat (the first run broke the one-chat-per-prompt rule, as ChatGPT's P03 did). ChatGPT (B): 24 of 25 (P10 fails).

**Known issue found by the evaluation.** The sample reorder playbook says Ramadan 2027 starts "around 18 February 2027"; it is expected around 8 February 2027. Claude pointed this out in P18. It is in the seed data, so a client's manager would correct it with `update_reorder_playbook`.
