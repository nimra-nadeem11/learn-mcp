# Tenancy decision record

Stockroom is signing many small distributors on a shared plan, and one large retailer that insists on its own database. One deployment must serve them all, and no company may ever see another's data.

A **tenant** is one customer company. Its ID is the organization ID in the sign-in database, called `org_id` in the business tables.

**Status:** decision written on 2026-12-13, before any step 7 code. The test results are added at the end.

## The three models

| | Shared tables with row-level security (pool) | One schema per company (bridge) | One database per company (silo) |
| --- | --- | --- | --- |
| **Isolation** | Postgres adds the company to every query. A forgotten filter still shows only the caller's rows, as long as the policy is forced on every table and the Worker can't skip it | Depends on every connection pointing at the right schema. A forgotten setting reads the wrong company | Strongest. There are no other company's rows in the database to leak. The risk moves to choosing the right connection |
| **Cost of one more company** | A few rows | One more set of tables | One more database, and a Hyperdrive config. A Neon project that nobody uses scales to zero |
| **Migrations** | Run once | Run once per company | Run once per company, so they need a script that covers all of them |
| **Noisy neighbours** | Most exposed: one company's heavy query slows the others | Still one shared compute | None with a Neon **project** per company, because each project has its own compute. Two databases on one Neon branch would still share it |
| **Backups** | Restored together. Putting back one company means copying out its rows | Hard to restore one company alone | Restored alone, if the company has its own Neon project |
| **Compliance** | Hardest to prove, and everyone is in one region | Little better than shared tables | Easiest: its own region, its own history and a clear answer to "where is our data?" |
| **Closing a company** | Delete by `org_id` in every table, then check that zero rows remain | Drop the schema | Delete the project |

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), [Neon plans](https://neon.com/docs/introduction/plans), [Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/) and the book's [lesson 19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/).

## Decision

1. **Most companies: shared tables with row-level security** (the `shared` tier). It costs almost nothing per company and has one set of migrations. Step 6 already forces the policy on every business table.
2. **The large retailer: its own Neon project** (the `enterprise` tier), with its own compute, history and Hyperdrive config.
3. **No schema per company.** It needs a migration per company like a separate database does, without giving separate compute or restores. Neon's guide doesn't generally recommend it either.

Every company starts on the shared tier. One moves to the enterprise tier only for a reason we can write down: a contract, a compliance rule, or a size that slows the others.

### Why a project, and not a second database on the same branch

A second database on the shared branch would keep the rows apart, but both would share one compute and be restored together. The retailer is paying to avoid exactly that.

### Limits we accept

- Cloudflare's free plan allows **10 Hyperdrive configs** per account, and each dedicated company needs one. That is enough for a few enterprise companies, not for all of them, which is one more reason to keep shared tables as the default.
- The shared tier can still have a noisy neighbour. The connector's 5-second statement timeout limits one query, not many. Limits per company come in step 11.
- The dedicated database has the same tables, the same `org_id` column and the same forced policies. They look unnecessary with one company inside, but they mean the tools need only one version of each query, and a wrong route finds no rows instead of someone else's.

## Where the company comes from

- The user picks a company while connecting, and the access token carries it. A token speaks for one company for its whole life.
- No tool, resource or prompt takes a company or user ID as input.
- On every request the server reads the user's membership and role from D1 again, so a removed member or a demoted admin loses access on the next call.
- To work in another company, the user reconnects. There is no switch-company tool.

## Every place that touches company data

What exists in the code copied from step 6, and what step 7 does with it:

| Place | Today (from step 6) | Plan for step 7 |
| --- | --- | --- |
| `/mcp` entry (`src/index.ts`) | Builds `{ userId, orgId, role }` from the token and D1 | Builds one tenant context, `{ orgId, userId, role, tier }`, and hands it to the server |
| 6 sales tools (`src/server.ts`) | Call `forTenant(identity, ...)`, which always uses the shared Hyperdrive config | Same calls, but the tenant router behind `forTenant` picks the database. The tools never see the tier |
| `list_company_members` | Reads D1, filtered by the token's company, admins only | Same, with the tenant context |
| New company tools | Don't exist | `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` |
| Resources and prompts | None | None added. The tests check that the lists are empty and that a guessed URI is refused. Later steps that add one get the same context |
| Workers KV | Not used | Company settings only, under `org:<orgId>:settings`, with the key always built by `tenantKey()` |
| Logs (`toolFailure`) | Tool, company and Postgres error code | The same, plus the request ID and which database binding was used. Never a token, an input or a row |
| Business data (Neon) | 10 tables, all with `org_id` and forced policies | Plus `tenants` and `company_settings`, with the same policies |
| Sign-in data (D1) | Users, companies, members, OAuth | Plus invitations, which are already in Better Auth's schema |
| Sign-in pages (`src/pages.ts`) | Show a user their own companies | Plus a signed-in page for accepting an invitation |
| Scripts | Run as the owner on one branch | One command migrates every tenant database |

### The tenant router (`src/router.ts`)

- A `tenants` table in the shared database holds `org_id`, `tier` and the name of the database binding. The Worker can read its own company's row and can't change it.
- A company with no row is on the shared tier, so a new sign-up works straight away.
- `scripts/provision-dedicated.ts` is the only way a company gets its own database. It fills that database first and changes the route last.
- If a row names a binding that doesn't exist, the request is **refused**. It never falls back to the shared database, because an enterprise order saved there would break the promise made to that customer.

### Names for later steps (`src/tenant.ts`)

- `tenantKey(ctx, ...parts)` gives `org:<orgId>:...` for KV.
- `tenantObjectName(ctx)` gives `org:<orgId>:user:<userId>` for Durable Objects.
- `TenantEnvelope` is `{ orgId, userId, requestId }`, for queue messages, Workflow runs, tasks and events. Whoever handles one checks the membership and role again before acting.

## A company's life

| Moment | What happens |
| --- | --- |
| Sign-up | The user gets a personal company on the shared tier and is its admin |
| Invite | An admin invites by email and role. The person signs in on the server's page and accepts |
| Remove | An admin removes a member, who is refused on the very next call, even with a token that hasn't expired |
| Move to enterprise | An operator creates the database, applies all migrations, copies the rows and changes the `tenants` row. No tool can do this |
| Close | An operator stops new sign-ins, deletes the company's rows and settings, its KV keys and its sign-in records, then checks that nothing is left. No tool can do this |

**Invitation limit.** An invitation can be accepted only by a signed-in user whose **verified** email matches it. This server sends no email, so nobody can verify an address by themselves yet. Until an email service is added, the operator has to mark an address as verified. Without that rule, anyone could sign up with someone else's address and take their invitation.

## Test results

Run on 2026-12-13 with `npm test`: **207 of 207 tests pass**, 47 of them in `test/tenancy/cross-tenant.test.ts`. The suite has three companies: two on the shared tier (in the same tables) and one with its own database. Each attack runs as shared -> dedicated, dedicated -> shared and shared -> shared neighbour.

| Attack | What stops it | Result |
| --- | --- | --- |
| Call every read tool and look for the other company's data | Company filter in each query, RLS, separate database | Nothing found |
| Guess an order number or a customer's name | Same | 0 orders, or "not found" |
| Forge a page cursor from the other company's order ID | The cursor is only a position, not a permission | Own orders only |
| Pass the other company's ID as `org_id`, `orgId`, `company` or `organizationId` | Strict input schemas | Refused by every tool |
| Guess a resource URI or a prompt name | The server has no resources or prompts | Error |
| Read or clear the other company's KV entry | Keys built by `tenantKey` | Not read, not changed |
| Run a query with no `WHERE` clause on each company table | RLS | Own rows only |
| Switch to, or connect as, a company the user isn't in | Better Auth checks membership | 403, or their own company |
| Keep using a valid token after removal | Membership read from D1 on every request | 403 |
| Both tiers call at the same time | One tenant context per request | No mix-up |

A test that can't fail proves nothing, so these leaks were planted one at a time and then removed. Each made the suite fail: RLS switched off, one cache key for all companies, input schemas that ignore unknown fields, a member list without its company filter, no membership check, and an enterprise company sent to the shared database. The first version of the suite missed the shared cache key, so a test was added for it.

Checked by hand on the dev databases with the MCP Inspector: an order recorded as the enterprise company (SO-1159) took its own database from 158 to 159 orders, and the shared database didn't change.

## Events (step 15)

Events are a new way for company data to leave the server, so they follow the same rules as tools.

- **Where an event is written.** In `event_outbox`, in the same transaction as the order that caused it, under the same forced row-level security as every business table. The row carries `org_id` and the step 7 envelope's user and request.
- **Who can read it.** `events/poll` and `list_recent_events` read the outbox through `forTenant()`, so only the caller's own company. Neither event type takes arguments, so no request can name another company.
- **Who it is delivered to.** The queue message names one company. The consumer reads that company's events and that company's `event_subscribers` rows, re-checks each subscriber's membership in D1 at that moment, and hands the events to the user's `UserState` object, named `org:<orgId>:user:<userId>` by the tenant helper. The object records the company it serves on first subscribe and refuses to deliver for any other.
- **A removed member.** Gets nothing: the consumer finds no membership, drops their subscriptions in their object and their index rows.
- **The sweeper.** Runs with no person behind it, as `system_events_sweeper`. It reads the list of company IDs from the sign-in database, checks each company for old unsent events in that company's own transaction (row-level security on, no SECURITY DEFINER function), then queues one message per company that has some; delivery goes through the same consumer and checks.
- **Webhook URLs.** Checked at subscribe time and before every delivery: https on port 443, a public DNS name (no IP address, no local names), every resolved address public, no redirects followed. Each delivery is signed with the subscriber's own secret.

| Attack | What stops it | Test |
| --- | --- | --- |
| Company B subscribes and waits for company A's orders | Delivery reads one company's subscribers, objects are named by company | `events.test.ts`: B's webhook gets nothing |
| B polls, or calls `list_recent_events`, for A's events | RLS on `event_outbox` | Nothing of A's |
| A transaction for B asks for A's outbox rows by `org_id` | RLS | 0 rows |
| An object is asked to deliver for a company it doesn't serve | The object's recorded owner | 0 POSTs |
| A removed member keeps a webhook subscription | Membership re-checked at delivery | Nothing sent, subscription dropped |
| The same event delivered twice (queue retry, sweeper) | Event ID per subscription in the object | One POST |
| A rolled-back order | The outbox row is in the same transaction | No event |
