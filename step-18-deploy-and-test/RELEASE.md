# Release checklist

Follow this for every release. Claude runs the commands; Nimra approves each deploy.

## Before the release

1. Bump the version in `package.json` and the MCP server (0.18.0, 0.18.1, and so on) and add a `CHANGELOG.md` entry.
2. Push to `main`. CI runs the typecheck, tests and architecture check, deploys to staging and runs the smoke test.
3. Run the cross-client test plan (`TEST-PLAN.md`) on staging: Claude as company A, ChatGPT as company B. Record results in `release/staging-run-<version>.md`.
4. Write `evals/release-gate.json` for this version with the pass counts per client.
5. Release gate (docs/agentic-app-verification.md): run `npm run verify:oracle` against staging and browser questions B1 to B3, and update `VERIFICATION.md` with the commit being released.
6. Review the release against `REVIEW.md`. No blocking finding may stay open.

## Deploy to production

7. Approve the `deploy-production` job in GitHub Actions (production environment, Nimra is the required reviewer).
8. For a risky change, use a gradual rollout instead: upload the version without traffic, deploy it at 10 percent beside the current version, watch, then go to 100 percent.
9. The smoke test runs on production straight after the deploy.

## After the release

10. For an hour, watch the error rate, tool-call durations, 401 and 403 counts and dead-letter queue messages: `npm run o11y:report`, Workers Logs and traces.
11. Run the ★ items of `TEST-PLAN.md` on production in claude.ai, Claude Desktop and ChatGPT.

## Rollback

If the smoke test fails, errors rise or a ★ item fails, roll back at once to the last good version, then investigate on staging:

```
npx cf workers deployments list --worker learn-mcp-step-18
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<last good version id>","percentage":100}]'
```

The same command with two versions (for example 90 and 10) is the gradual rollout in step 8.

A rollback changes code only. A database migration is not undone, so migrations must stay backward compatible with the previous version.

## Rollback practice log

| When (UTC) | Environment | From | To | Smoke | Result |
| --- | --- | --- | --- | --- | --- |
| 2026-12-27 | staging | 2f28432a (CI deploy) | c24a7227 (previous) | passed | rollback works in one command (deployment f686eb24) |
| 2026-12-27 | staging | c24a7227 | 2f28432a | passed | rolled forward again (deployment 40793196) |
