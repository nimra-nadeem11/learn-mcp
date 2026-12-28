# ARCHITECTURE.md: the boundaries of the Stockroom sales server

Coding agents write most changes to this server from step 17 on, and nobody reads every line. So the shape of the server is governed by the rules below instead (book lesson 15.10). Each rule was decided by the learner (Nimra, 2026-12-27) from what the code already did. `scripts/check-architecture.sh` checks every rule a text search can check, and CI runs it on every push (`.github/workflows/step-17.yml`).

**Changing a rule.** An agent may propose a change to a rule, but a rule and the code it governs never change in the same commit: first a commit that changes this file (and the check), reviewed on its own, then the code.

## The modules

| Module | Its one job |
| --- | --- |
| `src/index.ts` | The Worker's entry: `/mcp` behind OAuth, the tenant resolved once per request, rate limits, the queue and scheduled handlers |
| `src/tenant.ts` | Who is calling: company, user, role, scopes, from the verified token and D1; the tenant helpers for keys and names; the background-work envelope |
| `src/router.ts` | Which database a company uses, and `forTenant()`, the only way to its data |
| `src/db.ts` | The Postgres driver: one transaction with the company set for row-level security |
| `src/*-tools.ts`, `src/server.ts` | The MCP tools: input schemas, descriptions, annotations, and calls into the business modules |
| `src/orders.ts`, `sales.ts`, `imports.ts`, `reports.ts`, `events.ts`, `settings.ts`, … | Business logic, given a transaction (`Tx`) by `forTenant()` |
| `src/user-state.ts` | The per-user Durable Object (draft order, write limit) |
| `src/auth.ts`, `auth-instance.ts` | Better Auth (OAuth, companies, roles) on D1 |
| `src/audit.ts`, `tracing.ts`, `tool-errors.ts` | One log line and one trace span per tool call; errors without private data |
| `widgets/` | React widgets, built into `widgets/dist/*.html` and served as `ui://` resources by `src/widgets.ts` |

## The rules

| # | Rule | Why | Checked by |
| --- | --- | --- | --- |
| A1 | Only `src/db.ts` imports the database driver (`pg`), opens a transaction (`BEGIN`) or calls `set_config`. | One place sets the company for row-level security, so no code path can query without it. | `check-architecture.sh` |
| A2 | Only `src/router.ts` calls `inCompanyTransaction` and reads the Hyperdrive bindings (`env.HYPERDRIVE*`). Everything else calls `forTenant()`. | Tools never know whether a company is on the shared or a dedicated database, so a wrong route can't be written. | `check-architecture.sh` |
| A3 | Tools, resources and widgets never import the driver or a value from `src/db.ts`; a type-only `import type { Tx }` is allowed. | A tool that opens its own connection skips the tenant router and row-level security. | `check-architecture.sh` |
| A4 | KV keys, Durable Object names and rate-limit keys are built only by the tenant helpers in `src/tenant.ts` (`tenantKey`, `tenantObjectName`). No other file writes the `org` prefix, and only `src/user-state.ts` calls `idFromName`. | Every key starts with the verified company, so one company's cache, draft or limit can never be another's. | `check-architecture.sh` |
| A5 | Worker secrets (`env.*SECRET`) are read only in `src/auth-instance.ts`, `src/server.ts` and `src/billing.ts` (step 20: the only file that calls Stripe). | The fewer places hold a secret, the fewer can leak it into a log or a reply. | `check-architecture.sh` |
| A6 | No tool input schema has a company or user ID field (`orgId`, `userId`, `companyId`, `tenantId`, …). Only the background-work envelope in `src/tenant.ts` carries them. | The company comes only from the token; a model or a prompt injection can't choose another one. | `check-architecture.sh` (source) and `test/contract.test.ts` (live `tools/list`) |
| A7 | Widget source never imports from `src/`, and `src/` imports only the built `widgets/dist/` pages. | Widgets run in the client's iframe; server code (database, secrets) must never be bundled into them. | `check-architecture.sh` |

## What the check cannot see

The top comment of `scripts/check-architecture.sh` lists it: code that reaches the same thing another way (a dynamic import, a re-export, a string built at run time), an ID field under an unusual name, and whether row-level security really works. Those are covered by the tests (`test/tenancy/`, `test/tenant-isolation.test.ts`, `test/contract.test.ts`) and by review.
