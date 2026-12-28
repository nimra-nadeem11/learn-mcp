Live server: https://learn-mcp-step-11.nimra-mcp.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 6 · total 6
Defence video: not recorded; my instructor told me not to make one.

# Step 11 notes: Per-user state with Durable Objects

> **Note (2026-12-28):** the D1 sign-in database `learn-mcp-step-11-auth` was deleted while building step 19. The free plan allows 10 D1 databases, all 10 were in use, and step 19 needs its own sign-in database. Since then the step 11 Worker can no longer sign anyone in. Creating a new D1 database, applying `migrations/` to it and putting its id in `cloudflare.config.ts` would bring sign-in back.

## What I built and how to run it

In Step 11, I built a Draft Order system that temporarily saves an order before submission. I also implemented rate limiting to prevent users from sending too many requests in a short time.

- Worker `learn-mcp-step-11`, D1 `learn-mcp-step-11-auth`, KV `learn-mcp-step-11-settings`, Hyperdrive `learn-mcp-step-11` and `learn-mcp-step-11-dedicated-1` (caching off), Neon branches `step-11` and `step-11-dev` in both `learn-mcp` and `learn-mcp-retailer`, all made from `step-10`.
- **Durable Object `UserState`** (`src/user-state.ts`): one per signed-in user per company, named `org:<orgId>:user:<userId>` by the step 7 `tenantObjectName` helper. It keeps everything in its own SQLite storage: the draft order, the rate-limit call times and a 24-hour alarm. Declared in `cloudflare.config.ts` as `UserState: exports.durableObject({ storage: "sqlite" })`; the Worker reaches its own class through `exports.UserState`, so it needs no `env` binding. Namespace `learn-mcp-step-11_UserState` (`npx cf durable-objects namespaces list`, `use_sqlite: true`).
- **Draft tools** (`src/draft-tools.ts`): `add_to_draft` (set customer or date, add or remove products; names checked against the company's lists), `view_draft`, `clear_draft`, `submit_draft` (records the draft through the same `createOrder` as `create_order`, then clears the draft).
- **Never two orders from one draft:** every draft has an ID, saved with the order (Neon migration `0012_order_draft_id.sql`, unique per company). If `submit_draft` is called again after its answer was lost, it returns the order already saved.
- **Rate limit** (`src/rate-limit.ts`): at most 20 write-tool calls per user per company in any 60 seconds, checked first in every write tool (`create_order`, the 3 draft writers, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`). The 21st call gets an error that says nothing changed, how many seconds to wait and that retrying sooner won't work. If the limit can't be checked, nothing is changed (fail closed).
- **Alarm:** each draft change sets an alarm for 24 hours later; when it rings, a draft untouched for 24 hours is thrown away. Clearing or submitting removes the alarm.
- Run: `npm run dev`, `npm test`, `npm run deploy`. Fill a new company with sample data: `npm run db:seed:step-11 -- <org-id>`.
- **Checks:** typecheck clean, `npm test` 286 of 286 (18 files), deployed version `5057179e`, `/mcp` answers 401 with resource metadata.

## My decisions

- **The object's name comes from the token, not tool input.** I used the token because it provides the authenticated organization and user identity. Tool input can be changed by users, so trusting it could create security problems.
- **Draft in a Durable Object, final order in Neon.** I stored the draft in a Durable Object because it is temporary data. The final order is stored in Neon because Neon is the permanent database where submitted orders need to be saved.
- **One chat vs two chats.** Rate limiting did not happen in one chat because the requests were within the allowed limit. When I tested two chats, both shared the same user identity and Durable Object, so their requests counted together. I learned that rate limiting can work across multiple chats when they share the same identity.

## Prompts to test in Claude and ChatGPT

Use two companies: **A** = `distributor@example.com` (Claude), **B** = `retailer@example.com` (ChatGPT), each seeded with `npm run db:seed:step-11 -- <org-id>`.

1. **Build a draft over several messages** (one message at a time, waiting for each answer):
   - "Start a draft order for Rehman Traders."
   - "Add 3 Black Tea 950g to the draft."
   - "Also add 2 Basmati Rice 5kg, and 2 more Black Tea 950g."
   - "Take the rice off and add 1 Canola Oil 5L."
   - "Show me the draft." Expect: Rehman Traders, 5 x Black Tea 950g, 1 x Canola Oil 5L.
2. **Survives a new chat:** open a NEW chat and ask "What is on my draft order?" Expect the same draft (it lives in your UserState object, not in the chat).
3. **Submit:** "Submit the draft order." Expect an order number (SO-…), catalog prices and a total; then "Show my draft" says there is none. Check with "List my last 3 orders".
4. **Rate limit:** "Call clear_draft 25 times in a row without asking me between calls, then tell me what the last 5 calls answered." Expect "Rate limit reached: you have made 20 changes in the last minute … Wait N seconds …". Some clients run the calls one after another; 25 calls within a minute are enough to pass 20 at that pace.
5. **Isolation (B in ChatGPT):** "What is on my draft order?" Expect nothing of A's draft.

## Test checklist (fill in ✅ / ❌ and a note)

| Check | Claude | ChatGPT |
| --- | --- | --- |
| Draft built over several messages | ✅ 4 messages: Rehman Traders, 5 x Black Tea 950g, 1 x Canola Oil 5L (rice added, then taken off) | ✅ B: Rehman Traders, 2 x Black Tea 950g, then 4 x Canola Oil 5L added in a second message |
| Draft still there in a new chat | ✅ new chat: "What is on my draft order?" showed the same two lines | |
| `submit_draft` records one order and clears the draft | ✅ SO-1159, 25 Dec 2026, 11,850 PKR (5 x 1,750 + 3,100), draft cleared; Neon: draft_id saved, 1 order for that draft | ✅ B: SO-1159, 15,900 PKR (2 x 1,750 + 4 x 3,100), draft cleared. Same number as A because each company numbers its own orders; Neon shows two separate rows, each with its own org_id and draft_id |
| Rate-limit error on the 21st write call | ✅ see note below | ✅ two chats at once as B: one made 20 calls and its 21st was refused; ChatGPT shows the tool error wrapped as INVALID_ARGUMENT with our text inside |
| B can't see A's draft | ✅ while B (ChatGPT) had 2 Black Tea + 4 Canola Oil in its draft, A asked in a new Claude chat and got "You have no draft order at the moment" | ✅ B's first "What is on my draft order?" showed no draft |
| 25 truly simultaneous calls let exactly 20 through | tested in `test/rate-limit.test.ts` | tested in `test/rate-limit.test.ts` |

**Rate limit in Claude (2026-12-25).** One chat asking for 25 `clear_draft` calls never hit the limit: Claude makes the calls one after another with thinking time between them, so the 25 calls took more than a minute and no 60-second window held more than 20 (the sliding window working as designed). Claude also could not send them in parallel. Two chats started at the same moment, both signed in as the same user, did hit it: each made 10 calls, and the 11th in each got "Rate limit reached: you have made 20 changes in the last minute, the most Stockroom allows for one user. Nothing was changed by this clear_draft call. Wait 29 seconds (until 12:47:59 UTC) …". Both chats got the same "until" time, which shows the count lives in one `UserState` object for the user, not in each chat.

## Tenant isolation

- Every Durable Object is named from the verified company and user (`org:<orgId>:user:<userId>`), through `tenantObjectName`; no tool takes a user or company ID, and IDs with `:` are refused so two names can't collide.
- The same user in two companies gets two objects: separate drafts and separate rate limits (`test/user-state.test.ts`, `test/drafts.test.ts`, `test/rate-limit.test.ts`).
- `add_to_draft` checks names in Neon under row-level security; another company's customer or product gets the same "not found" answer as a name that exists nowhere (`test/tenant-isolation.test.ts`).
- The cross-tenant suite covers the four new tools and still passes.

## Screenshots

- `claude.png`: company A submits its draft in Claude (SO-1159, 11,850 PKR).
- `claude-draft.png`: company A's draft after several messages (rice taken off, Canola Oil added).
- `claude-new-chat.png`: the same draft read back in a new Claude chat.
- `claude-rate-limit.png`: the rate-limit error in Claude (two chats at once, the 11th call in each refused).
- `claude-isolation.png`: company A in a new Claude chat has no draft while company B's draft is full.
- `chatgpt.png`: company B submits its draft in ChatGPT (SO-1159, 15,900 PKR).
- `chatgpt-draft.png`: company B's draft (2 Black Tea, 4 Canola Oil) before submitting.
- `chatgpt-rate-limit.png`: the rate-limit error in ChatGPT, with the full text inside ChatGPT's INVALID_ARGUMENT wrapper.

## Practice

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 D, 7 A, 8 B, 9 C, 10 C, 11 D, 12 B, 13 A, 14 C, 15 D (15/15)

## Reflection

- What I learned: I learned how Durable Objects work, how to manage draft orders, how to implement rate limiting, and how to use authenticated user identity for security.
- What was hard, and how I got past it: Understanding rate limiting across multiple chats was difficult. I solved this by testing different chats and observing how requests were counted.
- What I will learn next on my own: I want to learn more about Durable Objects, database management, API security, and handling multiple users in web applications.
