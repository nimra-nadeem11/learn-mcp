# Release review rules (approved by Nimra, 2026-12-27)

Every release is reviewed against these rules before Nimra approves the production job. Each finding is marked:

- **Blocking**: production does not deploy until it is fixed and the affected checks are rerun.
- **Important**: fix in this release if it is small, otherwise record it in `CHANGELOG.md` under "Known issues" with a plan.
- **Minor**: record it and fix it when convenient.

## 1. Scope

- The release does what the approved `plan.md` says, and nothing outside it. Any change not in the plan is **blocking** until the plan is revised and approved.
- `package.json` version, the MCP server version and the `CHANGELOG.md` entry match.

## 2. Tenant isolation, permissions and secrets

- No tool, resource or prompt takes a company or user ID as input; the company comes only from the verified token. A breach is **blocking**.
- The cross-tenant suite passes. Any failure is **blocking**.
- Destructive and costly tools still confirm (sealed `requestState` or the two-call fallback). A missing confirmation is **blocking**.
- No secret, connection string, token or `.dev.vars` in the diff, the logs or the screenshots. Any leak is **blocking**.
- Staging and production use their own D1, KV, Hyperdrive, queues, Workflow and secrets. A shared resource is **blocking**.

## 3. Architecture

- `npm run check:architecture` passes, and no rule in `ARCHITECTURE.md` changed in the same change as the code it governs. A failure is **blocking**.

## 4. Tools

- Tool names, descriptions, Zod schemas and annotations (`readOnlyHint`, `destructiveHint`) are correct for what each tool does. A wrong annotation on a write or destructive tool is **blocking**; an unclear description that makes a client pick the wrong tool is **important**.

## 5. Evidence

- Typecheck, tests and the architecture check pass in CI on the commit being released. **Blocking** if not.
- `evals/release-gate.json` is for this version, on staging, at the minimum pass rate. **Blocking** if not.
- `npm run verify:oracle` against staging and browser questions B1 to B3 pass, and `VERIFICATION.md` names the commit being released. **Blocking** if not.
- The smoke test passes on staging, and on production right after the deploy (otherwise roll back).
