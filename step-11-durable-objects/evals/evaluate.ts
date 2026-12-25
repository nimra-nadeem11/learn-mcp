// Measures retrieval with the fixed question set (book lesson 19.16). Pure: no
// files, no network, no database, so the tests (in the Workers runtime) and the
// command-line script (scripts/eval-retrieval.ts) run the same code.
//
// It ranks passages exactly as search_sales_policy does (cosine similarity, top
// three, the same threshold), over the same passages the embed script stores.

import { cosineSimilarity, type Embedder } from "../src/embedding.ts";
import { TOP_K, passageText, splitIntoPassages } from "../src/policies.ts";

export interface Question {
  company: string;
  question: string;
  expect: { document: string; line: number } | "abstain";
}

export interface PolicyDoc {
  documentId: string;
  title: string;
  text: string;
}

export interface Scored {
  question: string;
  company: string;
  expect: Question["expect"];
  /** The top three, closest first, before the threshold. */
  top: { document: string; line: number; similarity: number }[];
}

export interface Report {
  threshold: number;
  /** Answerable questions whose expected passage came back in the top three, above the threshold. */
  foundInTop3: number;
  answerable: number;
  /** Off-topic questions where every passage was below the threshold. */
  abstainedCorrectly: number;
  offTopic: number;
  /** Answerable questions where the search abstained instead. */
  wrongAbstentions: number;
  misses: string[];
}

/** Embeds every passage and question once, and keeps each question's top three. */
export async function score(questions: Question[], documents: Record<string, PolicyDoc[]>, embed: Embedder): Promise<Scored[]> {
  const scored: Scored[] = [];
  for (const company of new Set(questions.map((q) => q.company))) {
    const docs = documents[company];
    if (!docs) throw new Error(`No policies for company "${company}".`);
    const passages = docs.flatMap((d) => splitIntoPassages(d.text).map((p) => ({ document: d.documentId, line: p.line, text: passageText(d.title, p) })));
    const passageVectors = await embed(passages.map((p) => p.text));
    const asked = questions.filter((q) => q.company === company);
    const questionVectors = await embed(asked.map((q) => q.question));
    asked.forEach((q, i) => {
      const top = passages
        .map((p, j) => ({ document: p.document, line: p.line, similarity: cosineSimilarity(questionVectors[i]!, passageVectors[j]!) }))
        .sort((a, b) => b.similarity - a.similarity || a.document.localeCompare(b.document) || a.line - b.line)
        .slice(0, TOP_K);
      scored.push({ question: q.question, company, expect: q.expect, top });
    });
  }
  return scored;
}

/** The two numbers CI watches, at one threshold. */
export function report(scored: Scored[], threshold: number): Report {
  const r: Report = { threshold, foundInTop3: 0, answerable: 0, abstainedCorrectly: 0, offTopic: 0, wrongAbstentions: 0, misses: [] };
  for (const s of scored) {
    const kept = s.top.filter((t) => t.similarity >= threshold);
    if (s.expect === "abstain") {
      r.offTopic++;
      if (kept.length === 0) r.abstainedCorrectly++;
      else r.misses.push(`${s.company}: "${s.question}" should abstain, but returned (${kept[0]!.document}, line ${kept[0]!.line}) at ${kept[0]!.similarity.toFixed(3)}`);
      continue;
    }
    r.answerable++;
    const { document, line } = s.expect;
    if (kept.some((t) => t.document === document && t.line === line)) r.foundInTop3++;
    else {
      if (kept.length === 0) r.wrongAbstentions++;
      const best = s.top[0];
      r.misses.push(`${s.company}: "${s.question}" expected (${document}, line ${line}), got ${kept.length === 0 ? `an abstention (best ${best?.document} line ${best?.line} at ${best?.similarity.toFixed(3)})` : kept.map((t) => `(${t.document}, line ${t.line})`).join(", ")}`);
    }
  }
  return r;
}

// ---- Products (find_products) ----------------------------------------------
// The same idea for products: each question lists the products a good answer may
// show, and the report also counts unrelated products that got past the
// threshold (a dish-washing bar for "something for frying food").

/** find_products returns at most this many by default, so the eval looks at the same number. */
export const PRODUCT_TOP = 5;

export interface ProductQuestion {
  question: string;
  /** Product names a good answer may show, or "abstain" when none fits. */
  expect: string[] | "abstain";
}

export interface ProductDescription {
  name: string;
  description: string;
}

export interface ProductReport {
  threshold: number;
  /** Questions where at least one acceptable product came back above the threshold. */
  found: number;
  answerable: number;
  abstainedCorrectly: number;
  offTopic: number;
  /** Products shown that the question didn't ask for, over all answerable questions. */
  unrelatedShown: number;
  misses: string[];
}

/**
 * Reads the sample descriptions from the migration that stores them
 * (product_description_defaults), so the eval measures exactly what the embed
 * script loads, with no second copy to drift.
 */
export function parseProductDefaults(migrationSql: string): ProductDescription[] {
  const rows = [...migrationSql.matchAll(/^\s*\('([^']+)',\s*'([^']+)'\)[,;]/gm)].map((m) => ({ name: m[1]!, description: m[2]! }));
  if (rows.length === 0) throw new Error("No product descriptions found in the migration.");
  return rows;
}

export interface ScoredProduct {
  question: string;
  expect: ProductQuestion["expect"];
  top: { name: string; similarity: number }[];
}

export async function scoreProducts(questions: ProductQuestion[], products: ProductDescription[], embed: Embedder): Promise<ScoredProduct[]> {
  const productVectors = await embed(products.map((p) => p.description));
  const questionVectors = await embed(questions.map((q) => q.question));
  return questions.map((q, i) => ({
    question: q.question,
    expect: q.expect,
    top: products
      .map((p, j) => ({ name: p.name, similarity: cosineSimilarity(questionVectors[i]!, productVectors[j]!) }))
      .sort((a, b) => b.similarity - a.similarity || a.name.localeCompare(b.name))
      .slice(0, PRODUCT_TOP),
  }));
}

export function reportProducts(scored: ScoredProduct[], threshold: number): ProductReport {
  const r: ProductReport = { threshold, found: 0, answerable: 0, abstainedCorrectly: 0, offTopic: 0, unrelatedShown: 0, misses: [] };
  for (const s of scored) {
    const kept = s.top.filter((t) => t.similarity >= threshold);
    if (s.expect === "abstain") {
      r.offTopic++;
      if (kept.length === 0) r.abstainedCorrectly++;
      else r.misses.push(`"${s.question}" should abstain, but showed ${kept.map((k) => k.name).join(", ")}`);
      continue;
    }
    r.answerable++;
    const wanted = s.expect;
    const unrelated = kept.filter((k) => !wanted.includes(k.name));
    r.unrelatedShown += unrelated.length;
    if (kept.some((k) => wanted.includes(k.name))) r.found++;
    else r.misses.push(`"${s.question}" found none of ${wanted.join(", ")} (best ${s.top[0]?.name} at ${s.top[0]?.similarity.toFixed(3)})`);
    if (unrelated.length > 0) r.misses.push(`"${s.question}" also showed ${unrelated.map((u) => `${u.name} (${u.similarity.toFixed(3)})`).join(", ")}`);
  }
  return r;
}

// ---- Search by words, for comparison ----------------------------------------

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Search by words as Postgres does with to_tsvector('simple', name) @@
 * plainto_tsquery('simple', request): a product matches only when every word of
 * the request is in its name. No stemming and no stop words, so it suits codes
 * and pack sizes ("950g", "3pk"), not questions in a user's own words.
 */
export function wordMatches(request: string, products: ProductDescription[]): string[] {
  const asked = words(request);
  if (asked.length === 0) return [];
  return products.filter((p) => asked.every((w) => words(p.name).includes(w))).map((p) => p.name);
}
