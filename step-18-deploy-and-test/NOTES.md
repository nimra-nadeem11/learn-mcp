Live MCP server URL (production): https://learn-mcp-step-18.nimra-mcp.workers.dev/mcp
Staging: https://learn-mcp-step-18-staging.nimra-mcp.workers.dev/mcp

> **Note (2026-12-28):** the cron trigger (the event outbox sweeper) of `learn-mcp-step-18-staging` was deleted in the dashboard while building step 19. The free plan allows 5 cron triggers per account, all 5 were in use, and step 19 needs its own. Staging still works; events whose queue send failed there are no longer sent again. A later staging deploy from CI would add it back, if a slot is free.

> **Note (2026-12-28):** the D1 sign-in database `learn-mcp-step-18-staging-auth` was deleted while building step 20 (the free plan allows 10 D1 databases, all were in use). Staging can no longer sign anyone in; the production Worker `learn-mcp-step-18` is not affected. Creating a new D1 database, applying `migrations/` and putting its id in the staging part of `cloudflare.config.ts` would bring it back.

Defence video: not recorded. Step 18 is a milestone, but my instructor told us not to record defence videos.

# Step 18 notes: Deploy and test

## Hours

About 12 hours, across 27 and 28 December 2026.

## My decisions

- I decided to use a separate staging environment to test changes safely before applying them to production.
- I chose to perform small tests in the production environment to make sure everything was working correctly and to reduce the risk of errors.

## What was built

- Staging and production environments, each with its own Worker, D1, KV, Neon database, Hyperdrive configs, queues, Workflow and secrets (`cloudflare.config.ts`, `plan.md`).
- CI (`.github/workflows/step-18.yml`): tests, staging deploy and smoke test, the release gate (`evals/release-gate.json`), then the production deploy after my approval.
- Release plan and rollback in `RELEASE.md` (rollback practised twice on staging), with `REVIEW.md`, `CHANGELOG.md` and `TEST-PLAN.md`.

## Testing and verification

- Staging, the full plan: Claude (company A) 34/34, ChatGPT (company B) 34/34 (`release/staging-run-0.18.0.md`).
- Levels 3 and 4 rerun on staging: browser B1 to B3 match the oracle, and `verify:oracle` passed 13 of 13 as expected, with planted O13 caught (`VERIFICATION.md`).
- Production, after the first deploy: smoke test passed. The ★ items passed in claude.ai, and the chart and isolation check passed in ChatGPT (`release/production-run-0.18.0.md`). Claude Desktop was not tested: on this computer it is signed in to another Claude account, which doesn't have my connector.
- Typecheck, architecture check, and 399 of 399 tests pass, including the cross-tenant suite.

## Findings

- ChatGPT sometimes answers without calling a tool: from conversation memory, or with a web search. It used the tool once the app was named.
- ChatGPT once used the wrong report tool (T19), and it asks its own confirmation before the server's, so the user says yes twice.
- An expired confirmation was refused after ChatGPT's hourly limit delayed my reply, so the requestState expiry works.
- To connect a second test user, the site's cookies must be cleared first, or the connector signs in as the first user.

## Practice

Practice: 1 C, 2 A, 3 B, 4 C, 5 B, 6 A, 7 D, 8 C, 9 D, 10 A, 11 A, 12 B, 13 D, 14 B, 15 D (15/15)

## Reflection

**What did I learn?** I learned how to work with the Step 18 environment, understand the workflow, and handle tasks more carefully. I also learned the importance of testing changes before applying them to production.

**What was difficult, and how did I solve it?** Understanding the different steps and troubleshooting issues was challenging. I solved problems by working step by step, checking the results, and using the available tools and guidance.

**What would I like to learn next?** I would like to improve my knowledge of database management, staging and production environments, and software testing so I can complete similar tasks more confidently and independently.
