// Runs the retrieval question set and reports the two numbers that matter:
// found in the top three, and correct abstentions; then the product set
// (evals/products.json) for find_products, which also counts unrelated products shown.
//
//   npm run eval:retrieval                 -> bge-m3 on Workers AI (needs .env.workers-ai)
//   npm run eval:retrieval -- --sweep      -> the same, at several thresholds, to choose one
//   npm run eval:retrieval:ci              -> the offline test embedder, as CI runs it
//
// --check compares with evals/baseline.json and exits with an error if either
// number dropped, so a change that makes retrieval worse fails the build.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { THRESHOLDS, testEmbed, type EmbedderName } from "../src/embedding.ts";
import { parseProductDefaults, report, reportProducts, score, scoreProducts, wordMatches, type PolicyDoc, type ProductQuestion, type Question } from "../evals/evaluate.ts";
import { POLICY_SETS, readPolicySet } from "./embed.ts";
import { workersAiEmbedder } from "./workers-ai.ts";

const EVALS = path.join(import.meta.dirname, "..", "evals");

export interface Baseline {
  foundInTop3: number;
  abstainedCorrectly: number;
}

export interface ProductBaseline {
  found: number;
  abstainedCorrectly: number;
  /** The most unrelated products the set may show in all. */
  maxUnrelatedShown: number;
}

const MIGRATION = path.join(import.meta.dirname, "..", "db", "migrations", "0009_policy_search.sql");

if (import.meta.main) {
  const args = process.argv.slice(2);
  const name: EmbedderName = args.includes("--test") ? "test" : "bge-m3";
  const embed = name === "test" ? testEmbed : workersAiEmbedder();
  const { questions } = JSON.parse(await readFile(path.join(EVALS, "retrieval.json"), "utf8")) as { questions: Question[] };
  const documents: Record<string, PolicyDoc[]> = {};
  for (const set of POLICY_SETS) documents[set] = await readPolicySet(set);

  const scored = await score(questions, documents, embed);
  const threshold = THRESHOLDS[name].policy;
  const line = (r: ReturnType<typeof report>) =>
    `threshold ${r.threshold.toFixed(2)}: found in top 3 ${r.foundInTop3}/${r.answerable}, abstained correctly ${r.abstainedCorrectly}/${r.offTopic}, wrong abstentions ${r.wrongAbstentions}`;

  if (args.includes("--sweep")) {
    console.log(`Embedder ${name}. Each question's best similarity:`);
    for (const s of scored) console.log(`  ${s.top[0]!.similarity.toFixed(3)}  ${s.expect === "abstain" ? "(off-topic) " : ""}${s.company}: ${s.question}`);
    for (let t = 0.1; t <= 0.801; t += 0.05) console.log(`  ${line(report(scored, Math.round(t * 100) / 100))}`);
  }

  const result = report(scored, threshold);
  console.log(`Embedder ${name}, ${line(result)}`);
  for (const miss of result.misses) console.log(`  miss: ${miss}`);

  if (args.includes("--check")) {
    const baselines = JSON.parse(await readFile(path.join(EVALS, "baseline.json"), "utf8")) as Record<EmbedderName, Baseline>;
    const base = baselines[name];
    if (result.foundInTop3 < base.foundInTop3 || result.abstainedCorrectly < base.abstainedCorrectly) {
      console.error(`Retrieval got worse than evals/baseline.json (${base.foundInTop3} found, ${base.abstainedCorrectly} abstained). Fix it, or explain the change before lowering the baseline.`);
      process.exitCode = 1;
    } else {
      console.log(`No drop against evals/baseline.json (${base.foundInTop3} found, ${base.abstainedCorrectly} abstained).`);
    }
  }

  // ---- Products (find_products) ----
  const { questions: productQuestions } = JSON.parse(await readFile(path.join(EVALS, "products.json"), "utf8")) as { questions: ProductQuestion[] };
  const products = parseProductDefaults(await readFile(MIGRATION, "utf8"));
  const scoredProducts = await scoreProducts(productQuestions, products, embed);
  const productLine = (r: ReturnType<typeof reportProducts>) =>
    `threshold ${r.threshold.toFixed(2)}: found ${r.found}/${r.answerable}, abstained correctly ${r.abstainedCorrectly}/${r.offTopic}, unrelated products shown ${r.unrelatedShown}`;

  if (args.includes("--sweep")) {
    console.log(`\nProducts, embedder ${name}. Each request's top results:`);
    for (const s of scoredProducts) console.log(`  ${s.expect === "abstain" ? "(off-topic) " : ""}${s.question}: ${s.top.map((t) => `${t.name} ${t.similarity.toFixed(3)}`).join(" | ")}`);
    for (let t = 0.3; t <= 0.801; t += 0.025) console.log(`  ${productLine(reportProducts(scoredProducts, Math.round(t * 1000) / 1000))}`);
  }

  const productResult = reportProducts(scoredProducts, THRESHOLDS[name].product);
  console.log(`Products, embedder ${name}, ${productLine(productResult)}`);
  for (const miss of productResult.misses) console.log(`  miss: ${miss}`);

  if (args.includes("--check")) {
    const baselines = JSON.parse(await readFile(path.join(EVALS, "baseline.json"), "utf8")) as { products: Record<EmbedderName, ProductBaseline> };
    const base = baselines.products[name];
    if (productResult.found < base.found || productResult.abstainedCorrectly < base.abstainedCorrectly || productResult.unrelatedShown > base.maxUnrelatedShown) {
      console.error(`Product search got worse than evals/baseline.json (${base.found} found, ${base.abstainedCorrectly} abstained, at most ${base.maxUnrelatedShown} unrelated).`);
      process.exitCode = 1;
    } else {
      console.log(`No drop against evals/baseline.json for products (${base.found} found, ${base.abstainedCorrectly} abstained, at most ${base.maxUnrelatedShown} unrelated).`);
    }
  }

  // ---- Product codes: search by words beside search by meaning ----
  if (args.includes("--codes")) {
    const { questions: codeQuestions } = JSON.parse(await readFile(path.join(EVALS, "product-codes.json"), "utf8")) as { questions: ProductQuestion[] };
    const byMeaning = await scoreProducts(codeQuestions, products, embed);
    const t = THRESHOLDS[name].product;
    console.log(`\nProduct codes: words beside meaning (meaning threshold ${t})`);
    byMeaning.forEach((s, i) => {
      const wanted = codeQuestions[i]!.expect as string[];
      const meaning = s.top.filter((x) => x.similarity >= t);
      const firstByMeaning = meaning.findIndex((x) => wanted.includes(x.name));
      const byWords = wordMatches(s.question, products);
      console.log(`  "${s.question}"`);
      console.log(`    meaning: ${firstByMeaning === -1 ? "not shown" : `rank ${firstByMeaning + 1} of ${meaning.length}`}  (${meaning.map((x) => `${x.name} ${x.similarity.toFixed(3)}`).join(" | ") || "abstained"})`);
    console.log(`    words:   ${byWords.length === 0 ? "no match" : byWords.join(", ")}`);
    });
    // And the ordinary product questions: does search by words find anything there?
    console.log(`  Ordinary product questions that search by words matches: ${productQuestions.filter((q) => wordMatches(q.question, products).length > 0).length}/${productQuestions.length}`);
  }
}
