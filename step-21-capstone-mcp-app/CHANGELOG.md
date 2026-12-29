# Changelog

## 0.21.0 (2026-12-29)

Stockroom Inventory, Stockroom's next product, built as the step 21 capstone on the server of steps 1 to 20. The sales tools, events, tasks, search, billing and the per-user Durable Object are gone; the security, tenancy, testing and release practice stays.

### Added

- 23 tools for stock, suppliers, stock movements, purchase orders, CSV imports, company settings, members and the reorder playbook (`NOTES.md`).
- Four screens chosen from intent: stock table, reorder form, PO card and inventory dashboard.
- Purchase order approval as a Workflow (`PurchaseOrderApproval`): auto-approval under the company's threshold, a manager's approval with daily reminders and expiry, then a delivery wait with an overdue reminder.
- CSV import of stock counts and price lists through a queue, idempotent per (import, row), with a dead-letter queue.
- Skills over MCP: `weekly-reorder-review` and a per-company reorder playbook, with a `get_reorder_playbook` fallback tool.
- A new Neon project (`stockroom-inventory`, branches production, staging and dev), new D1, Hyperdrive and queues per mode.
- `npm run hyperdrive:create`, which creates a Hyperdrive config from `hyperdrive.json` and deletes the file (Windows PowerShell 5.1 can't pass the JSON itself).
- `verification/oracle.md` and `oracle.json`, and `npm run verify:oracle` rewritten for the inventory tools.
- `CLIENT.md`, written with a classmate playing the client (Ayesha General Store). All five acceptance tests passed on production.

### Changed during the evaluation

- `record_stock_movement` and `import_stock_csv` descriptions: a CSV or a list of rows goes to `import_stock_csv`, exactly as given, so the confirmation and per-row report aren't skipped (evaluation P20 in ChatGPT). Staging version 2c0871f6, then production version 975fe4d6.

### Released

- Staging: `learn-mcp-step-21-staging`. Production: `learn-mcp-step-21`, version 975fe4d6-9d5e-4821-9de1-58a06f876d48 (smoke test passed).
