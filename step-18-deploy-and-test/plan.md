# Step 18 production plan

Status: **approved by Nimra on 2026-12-27** ("Haan, recommended").

The server is the step 17 sales server (30 tools, 4 widgets, Durable Object, two queues, a Workflow, events). This plan takes it to production with three modes from one `cloudflare.config.ts`, a CI pipeline that gates each deploy, and a release process with a rollback.

## 1. Three modes, one config file

`cloudflare.config.ts` becomes a switch on `ctx.mode`. Each mode gets its own resources, so a mistake in one can't reach another.

| | development | staging | production |
| --- | --- | --- | --- |
| Where it runs | Nimra's laptop (`cf dev`, port 9000) | Cloudflare | Cloudflare |
| Worker | none (local) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| URL (`BETTER_AUTH_URL`) | `http://localhost:9000` | `https://learn-mcp-step-18-staging.nimra-mcp.workers.dev` | `https://learn-mcp-step-18.nimra-mcp.workers.dev` |
| Sign-in database (D1) | local simulation | `learn-mcp-step-18-staging-auth` (new) | `learn-mcp-step-18-auth` (made in instruction 1) |
| Settings cache (KV) | local simulation | `learn-mcp-step-18-staging-settings` (new) | `learn-mcp-step-18-settings` (made) |
| Business data (Neon) | dev strings in `.env` (no Hyperdrive) | new databases `stockroom_staging` on the `step-13` branch of both Neon projects, through two new Hyperdrive configs | `step-13` branch (database `neondb`), through Hyperdrive `learn-mcp-step-13` and `-dedicated-1`, shared with steps 13 to 17 as before |
| Queues | local simulation | `learn-mcp-step-18-staging-order-imports`, `-events` and their two DLQs (new) | `learn-mcp-step-18-order-imports`, `-events` and their two DLQs (made) |
| Workflow | local simulation | `learn-mcp-step-18-staging-generate-sales-report` | `learn-mcp-step-18-generate-sales-report` |
| Durable Object `UserState` | local | its own, because it belongs to the staging Worker | its own, because it belongs to the production Worker |
| Rate-limit namespaces | 18001, 18002 | 18101, 18102 | 18001, 18002 |
| Secrets | `.dev.vars` | own `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET` | own, different values |
| Workers AI | the real model (as before) | the same binding | the same binding |

The Durable Object, the queues and the Workflow are declared once in the config. The mode only changes their names, so each Worker gets its own copy.

### Why staging uses a new database rather than a new Neon branch

Neon's free plan allows 10 branches per project, and all 10 are in use (production, then 05 to 13 in a chain). Only the leaf `step-13` could be deleted, and steps 13 to 17 use it. A new **database** on the same branch is a separate set of tables: staging rows can never appear in production queries, and the reverse is also true. Staging runs every migration from 0001 into `stockroom_staging`, which gives it its own empty, seeded copy. The cost is that staging and production share the branch's compute. That's acceptable for a bootcamp, and `NOTES.md` will say so. If the account were paid, the right choice is a branch `step-18-staging`.

The `stockroom_app` connector role belongs to the whole branch, so the new database uses the same role and password. **The connector-password script is never rerun:** rotating the password would break steps 13 to 17.

## 2. Custom domain

Nimra has no domain of her own, and a domain costs money. **Recommendation:** stay on the free `workers.dev` URLs above, and leave `domains` out of the config. The config gets a commented example (`domains: ["mcp.example.com"]` for production only), so adding one later is a single line plus a reconnect.

**Note on reconnecting:** tokens are issued for one URL (their audience). If the domain changes, every client has to reconnect.

## 3. Secrets

- Only secret **names** are in `cloudflare.config.ts` (`bindings.secret()`). No value is ever committed.
- Each deployed environment has its own random `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET`, sent with `cf deploy --mode <mode> --secrets-file <scratch file>`. The scratch file is deleted right after.
- CI repository secrets, which Nimra adds herself on github.com: `CLOUDFLARE_API_TOKEN` (a token with only *Workers Scripts: Edit*, *Workers KV: Edit*, *D1: Edit*, *Queues: Edit*, *Hyperdrive: Read*, *Workers AI: Read* and *Account Settings: Read* on her account) and `CLOUDFLARE_ACCOUNT_ID`. Optional: `ANTHROPIC_API_KEY` (see section 4).
- Neon owner strings stay in git-ignored `.env.step-18*` files, used only by the migration scripts. The new staging file is `.env.step-18-staging`.

## 4. CI/CD (`.github/workflows/step-18.yml`)

1. **On every push or pull request** that touches the step: `npm ci`, architecture check, typecheck, every test (the cross-tenant suite included) and the retrieval question sets. This needs no secrets.
2. **On a push to `main`**, after the tests pass: build once for staging (`cf build --mode staging`), deploy that build (`cf deploy --prebuilt`), then run a smoke test. The smoke test checks that `/mcp` answers 401 with the OAuth challenge and that the protected-resource metadata names the staging URL.
3. **Eval gate before production.** The step asks for the step 17 automated eval script to run against staging with an Anthropic API key. In step 17, Nimra chose the zero-cost route (no API key). **Recommendation:** the gate job runs `npm run evals` against staging when an `ANTHROPIC_API_KEY` secret exists, and blocks if the pass rate drops below step 17's final result (30 of 30). Without the key, it checks the committed manual-pass result for this release (`evals/release-gate.json`: commit, date, pass rate per client) and blocks if it's missing, older than the commit or below 30 of 30. Either way, a drop stops the release.
4. **Production** is a separate job in the GitHub environment `production`, with Nimra as the required reviewer. It builds with `cf build --mode production` from the same commit, deploys with `cf deploy --prebuilt`, then runs the smoke test on production. A build records its mode, so staging and production each get their own build of the same commit.

## 5. Releases and rollback

- **Versioning:** `package.json` and the MCP server version get a patch bump per release (0.18.0, 0.18.1, and so on). `CHANGELOG.md` gets one entry per release.
- **Database changes:** expand, then deploy, then contract. Migrations are applied to `stockroom_staging` first, then to production's `step-13` branch. Production stays additive-only, because steps 13 to 17 share it.
- **Gradual rollout:** upload a new version without sending it traffic, then deploy it at 10 percent beside the old one, then 100 percent. If something goes wrong, roll back.
- **Rollback:** `cf` rollback to the previous version, in one command. A practice rollback is done on staging, and also on production once, with Nimra's approval.
- **Watch after each release:** for an hour, look at the error rate, tool-call durations, 401 and 403 counts, and queue DLQ messages (`npm run o11y:report`, Workers Logs, traces).
- **Release gate (docs/agentic-app-verification.md):** before production, rerun the oracle comparison (`npm run verify:oracle` against staging) and browser questions B1 to B3 on staging, and update `VERIFICATION.md` for the commit being released.
- `REVIEW.md`: the review rules for each release, drafted in instruction 6 and approved by Nimra.

## 6. Cross-client test plan

`TEST-PLAN.md` gets one checklist covering every tool and widget, run in claude.ai, Claude Desktop and ChatGPT against **production**: Claude as company A (distributor@example.com), ChatGPT as company B (retailer@example.com). The test users also sign up on staging for the gates. Claude Free allows one custom connector, so the connector is switched between staging and production as needed.

## 7. What has to be deleted (free-plan limits)

| Limit | Now | Staging needs | Recommendation |
| --- | --- | --- | --- |
| D1 | 10 of 10 | 1 | Nimra deletes `learn-mcp-step-10-auth` (dashboard); a note goes in step 10's NOTES.md |
| Hyperdrive | 10 of 10 | 2 | Nimra deletes `learn-mcp-step-09` and `learn-mcp-step-09-dedicated-1`; step 09 already can't sign in since its D1 was deleted, so nothing more is lost; a note goes in step 09's NOTES.md |
| Neon branches | full | 0 | none (a new database instead) |

Hyperdrive configs hold a database password, so Nimra creates the two staging configs by running the `npx cf hyperdrive create` commands I give her in her own terminal. She types the password herself.

## 8. What Nimra does by hand

1. Approve this plan.
2. Delete one D1 database and two Hyperdrive configs (section 7).
3. Run two `cf hyperdrive create` commands and type the password herself.
4. Create a Cloudflare API token, then add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as repository secrets, and create the `production` environment with herself as required reviewer (github.com, Settings of her fork).
5. Approve every deploy.
6. Sign up the test users on staging and production, and connect Claude and ChatGPT.
