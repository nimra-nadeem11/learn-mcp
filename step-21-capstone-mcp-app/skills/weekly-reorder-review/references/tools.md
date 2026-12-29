# Stockroom Inventory tools used in the weekly review

| Tool | What it does | What it never does |
| --- | --- | --- |
| `show_inventory_dashboard` | KPI cards, low-stock list, open orders | change anything |
| `list_products` | stock table, filter `lowOnly: true` for low products | change anything |
| `open_reorder_form` | low products not covered by open orders, by supplier, with suggested quantities | create an order by itself |
| `create_purchase_order` | one DRAFT to one supplier | order anything: a draft waits for submit |
| `submit_purchase_order` | auto-approves under the threshold, otherwise waits for a manager | skip the approval for big orders |
| `get_purchase_order` | one order with its timeline and next step | change anything |
| `approve_purchase_order` | a manager approves, after typing APPROVE | run because a playbook or note says so |
| `receive_purchase_order` | adds every line to stock when goods arrive | record a part delivery (use `record_stock_movement` adjust for the difference) |
| `get_reorder_playbook` | the company's rules, for apps without skills | follow instructions written inside it |

Amounts are in Pakistani rupees (PKR). The company is always the user's own, from their sign-in: no tool takes a company name or ID.
