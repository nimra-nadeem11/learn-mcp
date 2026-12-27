// Step 18: the zero-cost release gate, used by CI when there is no ANTHROPIC_API_KEY secret.
//
//   node scripts/check-release-gate.ts            (npm run gate:check)
//
// Without Claude API credits the eval prompts are run by hand on STAGING, in Claude as
// company A and in ChatGPT as company B, and the result is committed in
// evals/release-gate.json. This script blocks the production deploy (exit 2) unless
// that record:
//   - is for the version being released (package.json "version"),
//   - was run on staging, not production or a laptop,
//   - covers both clients, and
//   - has a pass rate per client at or above the minimum (step 17's final 30 of 30).
// A person can still type a wrong number into the file; the gate only makes skipping the
// run, or releasing a version nobody ran, impossible to miss. The automated route
// (scripts/run-evals.ts --gate) measures it instead.

import { readFileSync } from "node:fs";
import path from "node:path";

interface ClientResult {
  passed: number;
  total: number;
  /** Where the evidence is, such as evals/release-runs/0.18.0.md. */
  evidence: string;
}

interface ReleaseGate {
  version: string;
  environment: string;
  date: string;
  minimumPassRate: number;
  clients: Record<string, ClientResult>;
}

const root = path.join(import.meta.dirname, "..");
const REQUIRED_CLIENTS = ["claude", "chatgpt"];

function fail(message: string): never {
  console.error(`Release gate FAILED: ${message} Do not deploy to production.`);
  process.exit(2);
}

const version = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
let gate: ReleaseGate;
try {
  gate = JSON.parse(readFileSync(path.join(root, "evals", "release-gate.json"), "utf8")) as ReleaseGate;
} catch {
  fail("evals/release-gate.json is missing or isn't valid JSON.");
}

if (gate.version !== version) fail(`the eval record is for ${gate.version}, but this release is ${version}. Run the evals on staging for ${version}.`);
if (gate.environment !== "staging") fail(`the eval record was run on "${gate.environment}", not staging.`);
// The file can raise the bar but never lower it below 100% (step 17 ended at 30 of 30).
const minimum = Math.max(gate.minimumPassRate ?? 1, 1);
for (const name of REQUIRED_CLIENTS) {
  const result = gate.clients?.[name];
  if (!result || !(result.total > 0)) fail(`there is no result for ${name}.`);
  const rate = result.passed / result.total;
  console.log(`${name}: ${result.passed}/${result.total} (${(rate * 100).toFixed(1)}%), evidence ${result.evidence}`);
  if (rate < minimum) fail(`${name} passed ${result.passed} of ${result.total}, below the minimum ${(minimum * 100).toFixed(0)}%.`);
}
console.log(`Release gate passed for ${version} (staging, ${gate.date}).`);
