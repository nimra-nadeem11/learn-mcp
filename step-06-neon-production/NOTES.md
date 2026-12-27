**Live MCP URL:** `https://learn-mcp-step-06.nimra-mcp.workers.dev/mcp`

> **Note (2026-12-25):** the Hyperdrive config `learn-mcp-step-06` was deleted while building step 11. The Cloudflare free plan allows 10 Hyperdrive configs per account, and all 10 were in use by steps 06 to 11, so step 11's second database could not get one. Since then the step 06 Worker still runs and still answers sign-in, but its data tools can't reach Neon. The code, tests and Neon branches `step-06` and `step-06-dev` are unchanged; recreating the Hyperdrive config (and putting its new id in `cloudflare.config.ts`) would bring the live tools back.

> **Note (2026-12-26):** the D1 sign-in database `learn-mcp-step-06-auth` was deleted while building step 16. The free plan allows 10 D1 databases, all 10 were in use, and step 16 needs its own sign-in database. Since then the step 06 Worker can no longer sign anyone in either. Creating a new D1 database, applying `migrations/` to it and putting its id in the step's config would bring sign-in back.

# Step 06 notes: Production data tools on Neon

## Setup decisions

- **Moved from Wrangler to the Cloudflare CLI (`cf`).** Steps 1 to 5 were on Wrangler. I committed the plain copy of step 5 first, then converted it: `wrangler.jsonc` became the typed `cloudflare.config.ts`, the build uses Cloudflare's Vite plugin, and `wrangler` is no longer a dependency.
- **Own resources.** Worker `learn-mcp-step-06`, D1 sign-in database `learn-mcp-step-06-auth`, Hyperdrive config `learn-mcp-step-06`, and a new `BETTER_AUTH_SECRET`.
- **Neon branches.** `step-06` (what the live server uses) and `step-06-dev` (where every migration ran first).
- **First deploy with a secret.** `cf workers secrets update` can't set a secret on a Worker that doesn't exist yet, so the first deploy used `cf deploy --secrets-file` with a git-ignored file that was deleted right after.

## Two database roles

| | `neondb_owner` | `stockroom_app` (the connector) |
| --- | --- | --- |
| Used by | my migration and seed scripts | the Worker, through Hyperdrive |
| Can change tables | yes | no |
| Can skip row-level security (`BYPASSRLS`) | yes, Neon gives it this | no |
| Can `TRUNCATE` | taken away | no |

- The connector is created in SQL (`0005_connector_role.sql`), because a role made in Neon's console gets `BYPASSRLS`.
- `FORCE ROW LEVEL SECURITY` makes the policies apply to a table's owner too. But Neon's `neondb_owner` has `BYPASSRLS`, which wins over `FORCE`. So the real protection is that **the Worker never signs in as the owner**.
- `scripts/connector-password.ts` makes a random password and writes it only to a git-ignored file. It is set with `ALTER ROLE`, so Postgres may keep that statement in its statistics or logs, which only the owner's side can see.

## Pooling: why Hyperdrive

Every Worker request is short and opens its own database connection. At a busy time, hundreds of requests would use up Postgres's connections. Hyperdrive keeps a small pool of connections to Neon open and lends them to requests.

- The Worker holds no connection string, only the `HYPERDRIVE` binding.
- Hyperdrive uses Neon's **direct** host, not the `-pooler` one, so there is one pool, not two.
- A pooled connection is used by one company and then by another. So `forTenant()` in `src/db.ts` opens a transaction and sets the company with `set_config('app.tenant_id', $1, true)`. The `true` means "for this transaction only": it is gone when the transaction ends.

### Why query caching is off

Hyperdrive's cache remembers an answer by the query and its parameters. It can't see which company the transaction is for, so it could give one company's rows to another. `"caching": { "disabled": true }` in the config turns it off.

### How I know the live server uses Hyperdrive

After calling the tools from Claude and ChatGPT, I asked Postgres who was connected:

```sql
SELECT usename, application_name FROM pg_stat_activity WHERE usename = 'stockroom_app';
```

Every row said `stockroom_app` and `Cloudflare Hyperdrive`. The Cloudflare dashboard shows the same traffic under **Hyperdrive**, the config, **Metrics**.

## Row-level security

`0006_row_level_security.sql` turns on and forces one policy, `tenant_isolation`, on all ten business tables (five in `public`, five in `staging`). A row can be read or written only when its `org_id` equals the company set for the transaction.

It fails closed. Signed in as the connector on my dev branch:

| | Orders I could see |
| --- | --- |
| No company set | 0 |
| Company set | 158 |
| The next transaction, company not set again | 0 |

Every query also has its own `org_id` filter. That is the first guard, and row-level security is the second.

## The new tools

- **`list_orders`**: filters by customer, product and dates, at most 50 orders a page. It uses a cursor (the date and ID of the last order seen), so an order added in between never makes another one repeat or disappear.
- **`get_sales_summary`**: totals by month, product or customer. The overall total stays the same when only the top few are listed.
- **`create_order`**: writes the order and its lines in one transaction, so a failure leaves nothing behind. The price comes from the `products` table, never from the model. A customer of another company gets the same "not found" answer as a name that exists nowhere.

## Three planted bugs, and which check caught each

A check that has never failed proves nothing, so `test/planted-bugs.test.ts` plants each bug on purpose, inside a transaction that is rolled back.

| Planted bug | Data matrix (tries every table and query as another company) | Query check (runs each query with and without row-level security) |
| --- | --- | --- |
| A policy with `WITH CHECK (true)` | **Caught it**: a row for another company got in | not its job |
| A query outside `forTenant` | **Caught it**: the company's own rows were missing, because no company was set | not its job |
| A query with no `org_id` filter | Missed it: row-level security still hid the other company's rows | **Caught it**: the two answers were different |

The third bug is why both checks are needed. Nothing leaks, so the data matrix passes, but one of the two guards is gone and nobody would notice.

`npm run db:check` runs a third check on a real branch: policies, grants, views, functions and roles. Both Neon branches answered "No gaps".

## Testing

- **Automated:** `npm test` runs 125 tests in the Workers runtime against the test run's own Postgres (PGlite), never Neon.
  - One test, where two companies call at the same time, failed once. It was not a leak: the test database accepted only 20 connections and refused one. I checked by lowering the limit to 8 (12 of the 20 calls were refused), then raised it to 200.
- **MCP Inspector (local, `step-06-dev`):** two pages of `list_orders` (158 orders, no repeats), `get_sales_summary` by customer (Green Valley Mart first, 821,050 PKR), and `create_order` (SO-1159, 3,500 PKR).
- **Claude (claude.ai, live server):** paged through 10 orders, the same ones as in the Inspector, then recorded SO-1159 for Rehman Traders (2 x Black Tea 950g, 3,500 PKR). Screenshot: `claude.png`.
- **ChatGPT (custom MCP app, live server):** signed in with the same account. Its second page showed SO-1159, the order I had just recorded from Claude. Then it recorded SO-1160 for Green Valley Mart (1 x Black Tea 950g, 1,750 PKR). Screenshot: `chatgpt.png`.
- **In the live database afterwards:** my company has 160 orders, and the other two companies still have 158 each.

## Reflection

- **What I learned:** I learned how company selection works and how different companies' orders are managed.
- **What was hard and how I got past it:** I faced Cloudflare login and C drive storage issues, but I worked through them.
- **What I will learn next on my own:** I want to learn how Hyperdrive connects databases and how different tools share data.
