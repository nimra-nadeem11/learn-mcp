import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAnswerFile, parseAnswerKeys, renderReport, scoreAll, type AnswerKey } from "./scorer.js";

// Paths are relative to this file, so "npm run score" works from the scorer folder.
const here = dirname(fileURLToPath(import.meta.url));
const stepDir = resolve(here, "..", "..");
const repoRoot = resolve(stepDir, "..");
const answersPath = join(stepDir, "work", "practice-answers.md");
const reportPath = join(stepDir, "work", "practice-scores.md");

try {
  const keys: AnswerKey[] = [];
  for (const dir of readdirSync(repoRoot).filter((d) => /^step-(0[1-9]|1\d|2[01])-/.test(d)).sort()) {
    const step = Number(dir.slice(5, 7));
    keys.push(...parseAnswerKeys(readFileSync(join(repoRoot, dir, "README.md"), "utf8"), step));
  }
  const answers = parseAnswerFile(readFileSync(answersPath, "utf8"));
  const result = scoreAll(keys, answers);
  writeFileSync(reportPath, renderReport(result, new Date().toISOString().slice(0, 10)));

  for (const d of result.byDomain) {
    console.log(`Domain ${d.domain} (${d.weight}%): ${d.right}/${d.answered}`);
  }
  console.log(`Wrote ${reportPath}`);
} catch (err) {
  console.error(`Scorer stopped: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
