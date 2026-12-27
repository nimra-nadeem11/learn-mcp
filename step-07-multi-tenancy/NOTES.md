**Live MCP URL:** `https://learn-mcp-step-07.nimra-mcp.workers.dev/mcp`

> **Note (2026-12-25):** the Hyperdrive configs `learn-mcp-step-07` and `learn-mcp-step-07-dedicated-1` were deleted while building step 12. The Cloudflare free plan allows 10 Hyperdrive configs per account, and all 10 were in use by steps 07 to 11, so step 12's two databases could not get one. Since then the step 07 Worker still runs and still answers sign-in, but its data tools can't reach Neon. The code, tests and Neon branches are unchanged; recreating the two Hyperdrive configs (and putting their new ids in `cloudflare.config.ts`) would bring the live tools back.

> **Note (2026-12-27):** the D1 sign-in database `learn-mcp-step-07-auth` was deleted while building step 17. The free plan allows 10 D1 databases, all 10 were in use, and step 17 needs its own sign-in database. Since then the step 07 Worker can no longer sign anyone in either. Creating a new D1 database, applying `migrations/` to it and putting its id in the step's config would bring sign-in back.

# Step 07 notes: Multi-tenancy

The full decision record, with the comparison of the three models, is in [TENANCY.md](TENANCY.md). These notes record how I set the step up and what I tested live.

## Setup

- **Own resources.** Worker `learn-mcp-step-07`, D1 sign-in database `learn-mcp-step-07-auth`, KV namespace for company settings, and a new `BETTER_AUTH_SECRET`.
- **Shared tier.** Neon branches `step-07` (live) and `step-07-dev` (every migration ran here first), reached through the Hyperdrive config `learn-mcp-step-07`.
- **Dedicated tier.** The retailer, as an enterprise company, has its own Neon project, reached through a second Hyperdrive config, `learn-mcp-step-07-dedicated-1`. Both configs sign in as `stockroom_app` (no `BYPASSRLS`), with query caching off.
- **New migration.** `0008_company_settings.sql`: one settings row per company, with the same forced row-level security as every other business table.
- **Checks.** Typecheck clean, `npm test` 207 of 207 (47 in `test/tenancy/cross-tenant.test.ts`), and `db:check` found no gaps on either live database.

## Live test companies

| Account | Company | Tier |
| --- | --- | --- |
| `distributor@example.com` | Distributor Test's company | shared tables |
| `retailer@example.com` | Retailer Test's company | dedicated Neon project |
| `buyer@example.com` | Buyer Test's company, and for a while a member of the retailer's company | shared tables |

All three are test accounts. I forgot the distributor's live password and the server sends no email, so I could not reset it. I made `buyer@example.com` for the two-company test instead.

## What I tested live (screenshots in `claude.png` and `chatgpt.png`)

| Test | Where | Result |
| --- | --- | --- |
| Distributor sees only their own orders (158) | Claude | Passed |
| Distributor asks for the retailer's order SO-1159 | Claude | Refused |
| Retailer sees only their own orders, then creates SO-1159 (159) | ChatGPT | Passed. Only the dedicated database grew; the shared one stayed at 158 |
| Retailer passes the distributor's company ID and asks for its orders | ChatGPT | Refused: no tool takes a company ID |
| Admin sets the large-order threshold to 20,000 PKR and invites a member | ChatGPT | Passed |
| Invitee accepts at `/invitations` | Browser | Passed after an operator marked the address verified |
| A user in two companies connects Claude | Claude | The company picker showed both. I picked the retailer, with no loop |
| As a member: list orders, then change the threshold | Claude | Saw 159 orders with SO-1159; the change was refused with 403 |
| Admin removes the member | ChatGPT | Passed |
| The removed member asks again, with a token that has not expired | Claude | Refused on the very next call |

Postgres showed `stockroom_app` connected through `Cloudflare Hyperdrive` on both the shared branch and the dedicated project.

### Why Claude said the error "gave no cause"

After the removal, the token was still validly signed. The server reads membership from D1 on every request, found no member row, and answered at the `/mcp` door with HTTP 403 and the message "You are no longer a member of the company this connection is for." No tool ran, so no data could leak. Claude shows a refused request as a plain failure and does not show that message. The protection worked. Only the wording was lost on the way.

## Reflection

What I learned: The most important point for me was that the server itself checks permissions, and my role can differ from company to company. I'm an admin in one company but only a member in the company this connection uses, so changing the threshold returned a 403 error and nothing changed.

What was difficult: After the first test, the server kept returning a general error that gave no cause. I retried and tried a different tool, and since both failed, I didn't treat the old order count as current.

What I'll learn next: On my own, I want to read about how an MCP server uses OAuth to identify the user and the company they're working in.
