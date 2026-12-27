# SECURITY.md: Stockroom sales server (step 16)

This is the threat model of the `learn-mcp-step-18` MCP server: what it protects, who might attack it, where they can get in, and the risks ranked by how much damage they could do. Each risk names the control that answers it. The **Fix and proof** section at the end lists, for each risk, what was changed in this step and the test that proves it.

Sources: [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices), [MCP authorization security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations), [MCP multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr), [OWASP LLM01 Prompt injection](https://genai.owasp.org/llmrisk/llm01-prompt-injection/).

## 1. What the server is

One Cloudflare Worker serves:

- **`/mcp`** (Streamable HTTP, stateless `createMcpHandler`, a fresh `McpServer` per request): 30 tools, the widget resources (`ui://`), skills (Skills over MCP), the Tasks extension (`tasks/*`, in front of the report Workflow) and the Events extension (`events/list|poll|subscribe|unsubscribe`).
- **`/api/auth/*` and `/.well-known/*`**: Better Auth as the OAuth 2.1 authorization server (sign-in, consent, token, Dynamic Client Registration, Client ID Metadata Documents, JWKS).
- **Pages**: `/login`, `/consent`, `/select-company`, `/invitations`.
- **Background work in the same Worker**: two queue consumers (order imports, event delivery) with dead-letter queues, a cron sweeper (`*/5`), the `GenerateSalesReport` Workflow, and the `UserState` Durable Object (draft order, write rate limit, event subscriptions).

Stores: D1 (sign-in data only), Neon through Hyperdrive (business data, row-level security on every business table), Workers KV (settings cache), Durable Objects (per user per company), Workers AI (embeddings, no key).

## 2. Assets

| # | Asset | Why it matters |
| --- | --- | --- |
| A1 | Each company's business data: customers, products, prices, orders, sales reports, policy documents, playbook | The client's core data. A leak to another company is the worst outcome (it fails the step outright). |
| A2 | Membership and roles (D1 `member` table) | Decides who may read, write and administer each company. |
| A3 | Access tokens and the signing keys (JWKS in D1), `BETTER_AUTH_SECRET` | Whoever holds them acts as a user. |
| A4 | The confirmation key (`REQUEST_STATE_SECRET`, new in this step) | Whoever holds it can forge a user's approval of a destructive action. |
| A5 | Neon credentials: the `stockroom_app` connector password (inside the Hyperdrive configs) and the owner connection strings (local `.env.step-18*` files only) | The owner role has `BYPASSRLS`: it can read every company. |
| A6 | Subscribers' webhook secrets (`whsec_...`) and URLs | Let someone forge event deliveries to a client. |
| A7 | Availability and cost: Worker CPU, Neon compute, Workers AI and queue quotas | Abuse runs up costs or locks real users out. |
| A8 | The audit trail | Needed to answer "who did what" after an incident. |

## 3. Attackers

| # | Attacker | What they have | What they want |
| --- | --- | --- | --- |
| T1 | Anyone on the internet | The public URL | Data without signing in, sign-up abuse, denial of service |
| T2 | A signed-in user of **another company** | A valid token for their own company | Company A's data, or to change it (guessed IDs, injected company names, shared caches) |
| T3 | A **member** of the same company | A valid member token | Admin actions: remove people, change settings, publish reports |
| T4 | A **removed or demoted** user | An unexpired token, or a job they started earlier | To keep acting after losing the right |
| T5 | **Whoever writes text the model will read**: a CSV export, a customer or product name, a display name, a policy document, the playbook, event data | Text in a tool result | Prompt injection: make the model call a write or destructive tool, or send data out |
| T6 | Another app or MCP server that saw the user's token, or a malicious client | A token issued for something else, or a stolen one | To replay it at this server (confused deputy, token passthrough) |
| T7 | The owner of a webhook URL, or of a client metadata URL | A URL the server will fetch | SSRF into private networks, or to make the server attack a third party |
| T8 | The model itself, acting on a misunderstanding | Every tool the token allows | Not malicious, but can call a destructive tool by mistake |
| T9 | Someone with access to the learner's laptop, repo or logs | Git history, `.dev.vars`, log lines | Secrets |

## 4. Entry points

1. `POST /mcp`: `tools/call` (30 tools), `resources/read` (widgets, skills), `tasks/*`, `events/*`. Every call needs a verified token.
2. The OAuth endpoints: authorize, token, register (open DCR), CIMD (fetches a URL the client names), consent and company picker.
3. Widgets: HTML shown in the host's sandboxed iframe; they call tools through the host (`callServerTool`), so they are just another tool caller.
4. Text that comes back into the model: tool results built from the database, CSV rows, import failure reasons, event payloads, policy search results, skill files.
5. Background inputs: queue messages, Workflow events (`waitForEvent`), the cron trigger. A queue message holds whatever was sent.
6. Outbound requests: webhook deliveries and the CIMD fetch.
7. The developer machine and CI: git, `.dev.vars`, `.env.step-18*`, `cf` login.

## 5. Top risks, ranked

Ranked by impact times likelihood for a multi-company sales server. "Before" is how step 15 stood.

| Rank | Risk | Attacker | Before (step 15) | Gap to close in step 16 |
| --- | --- | --- | --- | --- |
| R1 | **Cross-tenant access**: reading or changing another company's data by a guessed ID (runId, importId, orderNo, cursor), an injected company name, a shared cache key or a replayed confirmation | T2 | Company only from the verified token; RLS forced per transaction; tenant-prefixed KV and DO names; cross-tenant suite | Prove it for guessed IDs and for a confirmation replayed by another company's user |
| R2 | **Prompt injection through data turns a read into a write** (CSV text, names, documents, event data) | T5, T8 | Prices from the catalog; tools never take company IDs; React escapes widget text | Text from data is not marked as untrusted; destructive tools run on the model's word alone; no injection test |
| R3 | **Destructive or irreversible tools run without the user's approval**: `remove_member`, `clear_draft`, `cancel_sales_report`, `approve_report`, `update_company_settings`, `update_company_playbook`, `add_policy_document` (replaces a document) | T5, T8 | Only `destructiveHint`, a hint the host may ignore; the report's long-range confirmation | Elicitation with sealed `requestState`, and a two-call fallback |
| R4 | **Token misuse**: a token for another audience or issuer, an expired one, or this server passing a user's token on | T6 | `requireMcpAuth` checks signature, issuer, audience and expiry | The raw token is copied into every tool's `authInfo`, where any tool could forward it; no tests for wrong audience, issuer or expiry |
| R5 | **Over-powerful tokens**: every token can call every tool | T3, T5, T6 | Admin tools check the role read from D1 on each request | No scopes: a token can't be limited to reading |
| R6 | **Stale authority in background work**: a removed or demoted user's import, report or event delivery keeps acting | T4 | Imports, reports and event delivery re-check the role in D1 before acting; scheduled work runs as a service identity | Review every consequential step, and test removal and demotion mid-run |
| R7 | **SSRF through URLs the server fetches** (webhooks, CIMD) | T7 | https/443 only, no IP literals, blocked suffixes, DNS check for private ranges at subscribe and delivery, no redirects; CIMD only through Cloudflare's public network | Keep, and keep its tests in the suite |
| R8 | **Secrets in code, logs, errors or tool results** | T9 | Errors log a code, never a message; `.dev.vars` and `.env*` are git-ignored | Audit every log line, test that no secret or token reaches logs or results, document rotation |
| R9 | **Abuse and cost**: unlimited reads, searches (Workers AI) and webhook fan-out | T1, T2 | Write limit per user per company (Durable Object); Better Auth sign-in rate limits in D1 | A per-user limit on every call |
| R10 | **Malformed or oversized input** | T1-T3, T8 | Zod `strictObject` inputs with lengths and ranges on most tools | Review every schema, add tests for oversized and malformed input |
| R11 | **Page code in data shown in a widget or a page** (stored XSS) | T5 | React renders text; pages use `textContent` | Test that no widget uses raw HTML |
| R12 | **No audit trail of tool calls** | all | Scattered event logs | One audit line per tool call: user, company, tool, time, result, duration; never arguments, secrets or personal data |

Out of scope for this server (noted for the client's questionnaire): the hosts' own security (Claude, ChatGPT), Cloudflare's and Neon's infrastructure, and a full penetration test before a big launch.

## 6. Fix and proof

Every row names the test that proves it. `npm test` runs them all: 25 files, 379 tests, all passing on 2026-12-26.

| Risk | Fix | Test |
| --- | --- | --- |
| R1 | The company comes only from the verified token. RLS is set per transaction. Every input schema is strict, so a company ID or name passed as an argument is refused. KV and Durable Object names start with the company. Confirmation state is bound to the company and user. | `test/tenancy/cross-tenant.test.ts`: guessed order number, forged cursor, "no tool accepts another company's ID", another company's KV entry, shared settings cache, connecting as another company. `test/tasks.test.ts`: "refuses another company's task ID". `test/injection.test.ts`: "refuses another company's name passed as an argument" and "shows a company name that carries an instruction as quoted data". `test/confirm.test.ts`: another company's admin is refused. |
| R2 | Text from outsiders (names, CSV failure reasons, policy rules, products, event data, company names) is JSON-quoted after a "data, not instructions" notice (`src/untrusted.ts`). No server code acts on data. Destructive tools still need the user's confirmation. | `test/injection.test.ts`: "imports a CSV whose customer and product names carry instructions", "if a model obeys it anyway, the destructive call still stops at a confirmation", and "display name that carries an instruction". |
| R3 | Seven destructive tools ask first (`src/confirm.ts`). A form elicitation asks the user to type a word or an email. `requestState` is sealed with HMAC (`createRequestStateCodec`), bound to the company and user, carries the tool and a hash of the arguments, and expires after 5 minutes. Clients without elicitation get a two-call fallback with a sealed `confirmationToken`. | `test/confirm.test.ts`, 14 tests: wrong word, decline, tampered state, other arguments, other tool, replay by another admin, another company, expired, other key, and a member refused before any form is shown. |
| R4 | `requireMcpAuth` checks the signature, issuer, audience and expiry. `authInfo.token` is empty, so no tool can pass the user's token on. | `test/security.test.ts` R4: no token, wrong audience, wrong issuer, expired, another signing key, and `toAuthInfo` carrying no token. |
| R5 | Two scopes, `stockroom:read` and `stockroom:write`. Every request needs read. The 15 write tools declare `scopeChallenge` for write, which answers HTTP 403 `insufficient_scope`. Changes to tasks and events call `requireWrite`. Roles are still checked in D1. | `test/security.test.ts` R5: the scopes are advertised, a read-only token can read but not write, a token without the read scope is refused, and a member is refused an admin tool. |
| R6 | Every consequential background step reads membership and role from D1 again just before it acts. The cron sweeper runs as its own service identity. | `test/imports.test.ts`: "removed mid-import" and "demoted mid-import". `test/reports.test.ts`: "approver is demoted", "approver was removed" and "starter who was removed". `test/tasks.test.ts`: "starter is removed while the task waits". `test/events.test.ts`: "drops a removed member's subscriptions" and "as its own service identity". `test/tenant.test.ts`: removed and demoted users on their next call. |
| R7 | Webhooks: https only, no IP literals, a check that DNS doesn't point to a private range at subscribe time and at delivery, and no redirects. CIMD fetches only public https. | `test/events.test.ts`: "refuses a bad secret, http, an IP address and a host that points to a private address" and "redirects". `test/cimd-fetch.test.ts`: "refuses plain HTTP and private or local addresses". |
| R8 | Logs carry codes and IDs only (the embedding error now logs its name, not its message). `.dev.vars` and `.env*` are git-ignored. Rotation is in section 7. | `test/security.test.ts` R8: "keeps the access token and both Worker secrets out of everything it writes or answers". |
| R9 | A per-user limit on every call: Cloudflare rate limiting, 120 calls a minute, then HTTP 429 with Retry-After. Searches: 20 a minute. Writes: 20 a minute (Durable Object, step 11). Asking for a confirmation is not counted. | `test/security.test.ts` R9: 429 at the limit with another user unaffected, and the 21st search refused. `test/rate-limit.test.ts`. |
| R10 | Strict Zod schemas on every tool, with lengths, ranges, enums and formats. Display names are 1 to 100 characters with no control characters (a Better Auth hook). | `test/security.test.ts` R10: 14 bad inputs refused, nothing saved, long input never echoed back. `test/injection.test.ts`: "refuses a name with a new line, and one that is too long". |
| R11 | Widgets render data as text through React. No raw-HTML API is used anywhere. | `test/injection.test.ts`: "has no raw-HTML door in any widget source". |
| R12 | One `audit` log line per tool call (`src/audit.ts` wraps every registered tool): time, request, company, user, role, client app, tool, outcome and duration. Never the arguments, the results or any secret. | `test/security.test.ts` R12: "records who, which tool, when and the outcome, and never the arguments", and "marks a form confirmation as asked". |

## 7. Rotating secrets

No secret is in the code or the repo. Rotate a secret if it may have leaked, and once a year anyway. Claude writes the command; you run it in your own terminal and paste the value at its prompt.

| Secret | Where it lives | How to rotate | What breaks |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret; `.dev.vars` locally | Generate 32 random bytes, then run `npx cf workers secrets update BETTER_AUTH_SECRET` | Every session: users sign in again and AI apps reconnect |
| `REQUEST_STATE_SECRET` | Worker secret; `.dev.vars` locally | Generate 32 random bytes, then run `npx cf workers secrets update REQUEST_STATE_SECRET` | Confirmations still in flight (at most 5 minutes old) are refused; the user just asks again |
| `stockroom_app` database password | Inside the Hyperdrive configs | Reset the role's password in the Neon console, then update each Hyperdrive config with `npx cf hyperdrive update` in your own terminal | Calls fail until Hyperdrive has the new password |
| Neon owner connection string | Git-ignored `.env.step-18*` files, used only by the migration scripts | Reset the owner password in the Neon console, then update the files | Only the migration and seed scripts |
| Webhook secrets | Chosen by each subscriber, kept in their Durable Object | The subscriber unsubscribes and subscribes again with a new secret | That one subscription, until it subscribes again |
| JWT signing keys | Better Auth's `jwks` table in D1 | Better Auth rotates them; the old public key stays published until its tokens expire | Nothing |
