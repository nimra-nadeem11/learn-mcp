# Tenancy decision record: Stockroom Inventory

Stockroom sells Inventory to many small distributors and retailers. One deployment serves them all, and no company may ever see or change another's stock, suppliers, purchase orders, imports, settings or playbook.

A **tenant** is one customer company: one Better Auth organization, whose ID is `org_id` on every business row.

**Status:** decided on 2026-12-29 (step 21 design, `NOTES.md`), carried over from the decisions of steps 6, 7 and 16. Test results are at the end.

## Decision

1. **Every company on shared tables with row-level security** (the pool model). It costs a few rows per company, has one set of migrations, and the Postgres policy holds even when a query forgets its filter.
2. **No dedicated database (enterprise tier) in this product.** No Inventory customer asks for its own database yet, and each one would cost another Neon project and one of the free plan's 10 Hyperdrive configs. `src/router.ts` keeps `forTenant()` as the only door, so adding the tier later changes no tool.
3. **No schema per company.** It needs a migration per company, like a separate database, without separate compute or restores.

The trade-offs of the three models are in the step 7 record and the book's [lesson 19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/).

## Where the company comes from

- The user picks a company while connecting, and the access token carries it for its whole life. To work in another company, the user reconnects; there is no switch-company tool.
- No tool, resource, skill or widget takes a company or user ID. Every input schema is strict, so an extra `orgId` or `company` field is refused (architecture rule A6, `test/contract.test.ts`).
- On every request the server reads the user's membership and role from D1 again (`src/tenant.ts`), so a removed member or a demoted manager loses access on the next call.
- Roles: **manager** (Better Auth `owner` or `admin`) and **staff** (`member`). Managers approve, reject and cancel purchase orders, import CSVs, change settings and the playbook, and manage members.

## Every place that touches company data

| Place | How it stays inside one company |
| --- | --- |
| Neon business tables (10: products, suppliers, stock movements, purchase orders, their lines and events, company settings, company playbook, stock imports and their rows) | `org_id` on every row; RLS **forced** with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`; the Worker connects as `stockroom_app` (no `BYPASSRLS`, no superuser) through Hyperdrive with query caching **off**; the company is set per transaction in one place (`src/db.ts`, rule A1) |
| Tools (23) | Call `forTenant(tenant, …)` and never see a binding or connection (rules A2, A3). A SKU, supplier or PO number from another company is "not found", exactly like one that exists nowhere |
| PO numbers and SKUs | Unique **per company** (`UNIQUE (org_id, …)`), so two companies can both have `PO-50` or `TEA-950`; each sees only its own |
| Purchase order Workflow | Each run carries the tenant envelope (`orgId`, `userId`, `requestId`). Before it marks an approved PO as sent, it reads in D1 whether the approver is still a manager and the submitter still a member, and refuses the PO (with the reason on its timeline) if either right is gone. The approval itself is a manager's tool call, checked like any other |
| CSV import queue | Each message carries the envelope. The consumer re-checks the importer's membership and manager role before each batch, writes in that company's transaction, and is idempotent by (import, row) |
| Skills | `weekly-reorder-review` is shared; `company-reorder-playbook` is listed and served only to its company, read through `forTenant()`, with `cacheScope: "private"` |
| Widgets | Call tools through the host (`callServerTool`), so they are just another tool caller; they never send a company |
| Rate limits | Keyed by `org:<orgId>:user:<userId>`, built by `tenantObjectName()` (rule A4) |
| Confirmations | The sealed `requestState` and `confirmationToken` are bound to company, user, tool, a hash of the arguments and a 5-minute expiry |
| Logs and traces | Carry `orgId` and IDs only, never names, rows or arguments |
| D1 (sign-in) | Users, organizations, members, invitations, OAuth; read by Better Auth, which checks membership |

## A company's life

| Moment | What happens |
| --- | --- |
| Sign-up | The user gets a personal company and is its owner (a manager) |
| Invite | A manager invites by email and role (`invite_member`); the person signs in on the server's page and accepts |
| Remove | A manager removes a member (`remove_member`, confirmed); the member is refused on the very next call, and their waiting PO or running import stops at its next step |
| Close | An operator deletes the company's rows in every table, its sign-in records, and checks that nothing is left. No tool can do this |

## Test results

Run on 2026-12-29 with `npm test`: **265 of 265 tests pass** in 20 files. The tenancy proof is in three of them:

- `test/tenancy/cross-tenant.test.ts`: three companies (two distributors and a retailer) with the **same** SKUs and PO numbers, each with a secret supplier, product and PO.
- `test/tenant-isolation.test.ts`: the data matrix. Every table, every business query and every one of the 23 tools, signed in as company A, never shows anything of company B's (B's rows are marked "Brightline" / `BRT-` so a leak is visible).
- `test/planted-bugs.test.ts`: bugs planted on purpose to show the matrix can fail.

| Attack | What stops it | Result |
| --- | --- | --- |
| Call every read tool and look for the other company's data | Company filter in each query and RLS | Nothing found |
| Use another company's SKU, supplier or PO number | Same, and per-company unique keys | "Not found"; no stock moved |
| The same PO number in both companies | Per-company keys and RLS | The caller's own PO only |
| Forge a page cursor naming another company's SKU | The cursor is a position, not a permission | Own products only |
| Pass another company's ID as `orgId`, `org_id`, `company`, `companyId` or `tenantId` | Strict input schemas | Refused by every tool |
| Guess a resource URI, prompt or another company's playbook skill | None exist for the caller | Error |
| Read settings or a playbook another company just saved | RLS and per-transaction company | Caller's own only |
| A query with no `WHERE` clause on each table | RLS, forced even for the owner | Own rows only |
| Connect as, or switch to, a company the user isn't in | Better Auth membership check | 403, or their own company |
| Keep using a valid token after removal | Membership read from D1 on every request | 403 on every door |
| A removed or demoted user's PO approval or import keeps running | Role re-checked before each consequential step | Stops, `refused`, nothing changed (`test/purchase-orders.test.ts`, `test/imports.test.ts`) |
| Three companies call at the same time | One tenant context per request | No mix-up |

Planted bugs, each caught: a policy whose `WITH CHECK` is `true` (a row for another company gets in), a query outside `forTenant()` (fails closed and finds nothing), and a tool query with no `org_id` (not caught by the matrix, because RLS still hides the rows, but caught by running the query as a role that skips RLS). The database check (`npm run db:check`) also reports "No gaps" on the dev, staging and production branches (2026-12-29).
