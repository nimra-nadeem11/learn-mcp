# SECURITY.md: Stockroom Inventory (step 21)

The threat model of the Stockroom Inventory MCP server (`learn-mcp-step-21`, and `learn-mcp-step-21-staging`): what it protects, who might attack it, where they can get in, and the risks ranked by damage. Each risk names its control and the test that proves it. It carries over the step 16 controls, applied to the new product.

Sources: [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices), [MCP authorization security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations), [MCP multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr), [OWASP LLM01 Prompt injection](https://genai.owasp.org/llmrisk/llm01-prompt-injection/).

## 1. What the server is

One Cloudflare Worker per mode serves:

- **`/mcp`** (Streamable HTTP, stateless `createMcpHandler`, a fresh `McpServer` per request): 23 tools, four widget resources (`ui://`) and two skills (Skills over MCP).
- **`/api/auth/*` and `/.well-known/*`**: Better Auth as the OAuth 2.1 authorization server (sign-in, consent, token, Client ID Metadata Documents, Dynamic Client Registration, JWKS).
- **Pages**: `/login`, `/consent`, `/select-company`, `/invitations`, and the legal pages.
- **Background work in the same Worker**: the CSV import queue consumer with its dead-letter queue, and the `PurchaseOrderApproval` Workflow.

Stores: D1 (sign-in data only) and Neon through Hyperdrive (business data, row-level security forced on every table). No KV, no Durable Objects, no outbound webhooks.

## 2. Assets

| # | Asset | Why it matters |
| --- | --- | --- |
| A1 | Each company's stock, costs, suppliers and their terms, purchase orders, imports, settings and playbook | The customer's core data. A leak to another company fails the product (and the step) outright |
| A2 | Membership and roles (D1 `member` table) | Decide who may approve money (POs), change stock and manage people |
| A3 | Access tokens, the JWKS signing keys and `BETTER_AUTH_SECRET` | Whoever holds them acts as a user |
| A4 | `REQUEST_STATE_SECRET` | Whoever holds it can forge a manager's confirmation of an approval, cancellation or removal |
| A5 | Neon credentials: the `stockroom_app` password (inside the Hyperdrive configs) and the owner strings (local `.env.step-21*` files only) | The owner role has `BYPASSRLS` and reads every company |
| A6 | The integrity of stock levels and approvals | A wrong approval spends the customer's money; a wrong count leads to stock-outs |
| A7 | Availability and cost: Worker CPU, Neon compute, queue and Workflow quotas | Abuse runs up cost or locks users out |
| A8 | The audit trail | Answers "who approved this?" after an incident |

## 3. Attackers

| # | Attacker | What they have | What they want |
| --- | --- | --- | --- |
| T1 | Anyone on the internet | The public URL | Data without signing in, sign-up abuse, denial of service |
| T2 | A signed-in user of **another company** | A valid token for their own company | Company A's data, or to change it (guessed SKUs, PO numbers, cursors, injected IDs) |
| T3 | A **staff member** of the same company | A valid member token | Manager actions: approve their own big PO, cancel POs, import, remove people |
| T4 | A **removed or demoted** user | An unexpired token, or a PO or import they started | To keep acting after losing the right |
| T5 | **Whoever writes text the model reads**: a supplier note, a product name, a CSV row, a display name, the playbook | Text in a tool result | Prompt injection: make the model approve, cancel or import |
| T6 | Another app that saw the user's token, or a malicious client | A token issued for something else, or a stolen one | To replay it here (confused deputy, token passthrough) |
| T7 | The owner of a client metadata URL | A URL the server fetches | SSRF into private networks |
| T8 | The model itself, by mistake | Every tool the token allows | Not malicious, but may call a destructive tool wrongly |
| T9 | Someone with the learner's laptop, repo or logs | Git history, `.dev.vars`, `.env*`, log lines | Secrets |

## 4. Entry points

1. `POST /mcp`: `tools/call` (23 tools), `resources/read` (widgets, skills). Every call needs a verified token.
2. The OAuth endpoints: authorize, token, register, CIMD (fetches a URL the client names), consent and company picker.
3. Widgets in the host's sandboxed iframe; they call tools through the host, so they are just another tool caller.
4. Text that comes back into the model: product and supplier names and notes, CSV failure reasons, PO timelines, the playbook, people's names.
5. Background inputs: queue messages and Workflow events (`po-changed`). A queue message holds whatever was sent; an event is only a nudge.
6. The developer machine and CI: git, `.dev.vars`, `.env.step-21*`, the `cf` login.

## 5. Top risks, ranked, with fix and proof

`npm test` runs every test named here: 20 files, 265 tests, all passing on 2026-12-29.

| Rank | Risk | Attacker | Fix | Test |
| --- | --- | --- | --- | --- |
| R1 | **Cross-tenant access** by a guessed SKU, supplier or PO number, a forged cursor, an ID passed as an argument or a replayed confirmation | T2 | Company only from the verified token; RLS forced per transaction through `stockroom_app`; per-company unique keys; strict schemas; confirmations bound to company and user | `test/tenancy/cross-tenant.test.ts`, `test/tenant-isolation.test.ts` (every table, query and tool), `test/confirm.test.ts` "replayed by an admin of ANOTHER company", `test/injection.test.ts` "another company's name passed as an argument" (see `TENANCY.md`) |
| R2 | **Unapproved spending or loss**: a big PO sent without a manager, staff approving, a PO cancelled, stock overwritten by an import, a member removed, all on the model's word | T3, T5, T8 | Seven destructive tools ask first: `approve_purchase_order`, `reject_purchase_order`, `cancel_purchase_order`, `import_stock_csv`, `update_company_settings`, `update_reorder_playbook`, `remove_member`. A form elicitation; `requestState` sealed with HMAC, bound to company, user, tool and an argument hash, 5-minute expiry; a two-call `confirmationToken` fallback. Approval is manager-only, and POs over the company's threshold can't skip it | `test/confirm.test.ts` (14 tests, including "covers every destructive tool"), `test/purchase-orders.test.ts` "staff can't approve; a manager confirms", `test/imports.test.ts` "asks for confirmation first" |
| R3 | **Prompt injection through data** turns a read into an approval, cancellation or import | T5, T8 | Outsiders' text (names, notes, CSV reasons, the playbook) is quoted after a "data, not instructions" notice (`src/untrusted.ts`); no server code acts on data; destructive tools still need the user's confirmation | `test/injection.test.ts`: "a supplier note and a product name that carry instructions", "if a model obeys it anyway, the destructive call still stops at a confirmation", display and company names |
| R4 | **Stale authority in background work**: a removed or demoted user's PO is sent, or their import keeps writing | T4 | The Workflow re-checks the approver (still a manager) and submitter (still a member) before sending; the import consumer re-checks the importer's manager role before each batch; both stop with the reason | `test/purchase-orders.test.ts` "approver was demoted", "submitter was removed"; `test/imports.test.ts` "removed mid-import", "demoted mid-import"; `test/tenant.test.ts` next-call refusal |
| R5 | **Token misuse**: another audience or issuer, expired, or passed on by the server | T6 | `requireMcpAuth` checks signature, issuer, audience and expiry; `authInfo.token` is empty, so no tool can forward it | `test/security.test.ts` R4 |
| R6 | **Over-powerful tokens** | T3, T5, T6 | Scopes `stockroom:read` and `stockroom:write`; the 12 write tools declare `scopeChallenge` (HTTP 403 `insufficient_scope`); roles still checked in D1 | `test/security.test.ts` R5 |
| R7 | **Secrets in code, logs, errors or results** | T9 | Logs carry codes and IDs only; `.dev.vars`, `.env*` and `hyperdrive.json` are git-ignored; `hyperdrive:create` deletes `hyperdrive.json` after use; rotation in section 6 | `test/security.test.ts` R8, `test/tenant-isolation.test.ts` "logs" |
| R8 | **Abuse and cost** | T1, T2 | 120 calls a minute per user per company (HTTP 429 with Retry-After); 30 writes a minute; the write limit fails closed if it can't be checked; CSV imports capped in rows | `test/security.test.ts` R9, `test/rate-limit.test.ts` (3 tests), `test/imports.test.ts` "too many rows" |
| R9 | **Malformed or oversized input** | T1-T3, T8 | Zod `strictObject` on every tool, with lengths, ranges, enums and formats; quantities positive integers | `test/security.test.ts` R10, `test/injection.test.ts` "a name with a new line" |
| R10 | **SSRF through CIMD** | T7 | Only public https, no redirects followed | `test/cimd-fetch.test.ts` (4 tests) |
| R11 | **Stored XSS** in a widget or page | T5 | React renders text; pages use `textContent`; no raw-HTML API anywhere | `test/injection.test.ts` "no raw-HTML door in any widget source" |
| R12 | **No audit trail** | all | One `audit` line per tool call: time, request, company, user, role, client, tool, outcome, duration; never arguments or results. PO approvals are also on the PO's own timeline | `test/security.test.ts` R12 |

Out of scope (for the client's questionnaire): the hosts' own security (Claude, ChatGPT), Cloudflare's and Neon's infrastructure, and a penetration test before a big launch.

## 6. Rotating secrets

No secret is in the code or the repo. Rotate a secret if it may have leaked, and once a year anyway. Claude writes the command; you run it in your own terminal.

| Secret | Where it lives | How to rotate | What breaks |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret per mode; `.dev.vars` locally | `npx cf workers secrets update BETTER_AUTH_SECRET` with 32 new random bytes | Every session: users sign in again |
| `REQUEST_STATE_SECRET` | Worker secret per mode; `.dev.vars` locally | `npx cf workers secrets update REQUEST_STATE_SECRET` | Confirmations in flight (at most 5 minutes old); the user asks again |
| `stockroom_app` password | Inside each Hyperdrive config | `npm run db:connector-password:production` (or `:staging`), then update the Hyperdrive config in your own terminal | Calls fail until Hyperdrive has the new password |
| Neon owner strings | Git-ignored `.env.step-21*` files, used only by the db scripts | Reset the owner password in the Neon console, then update the file | Only the db scripts |
| JWT signing keys | Better Auth's `jwks` table in D1 | Better Auth rotates them | Nothing |
