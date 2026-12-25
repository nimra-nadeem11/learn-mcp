import { z } from "zod";
import type { Tx } from "./db.ts";
import { toSqlVector } from "./embedding.ts";

// Policy documents and search by meaning. Every function here runs inside the
// transaction forTenant() opened, with the company already set, so row-level
// security limits every query to that company. The org_id filters are a second
// lock on the same door, never the only one. No Cloudflare import: the embed
// script uses this file too.

/** One rule of a document, ready to embed. `line` is where it is in the document. */
export interface Passage {
  line: number;
  content: string;
}

export const DOCUMENT_MAX_CHARS = 20_000;
export const RULES_MAX = 60;
const RULE_MAX_CHARS = 1_000;

/** A mistake in the document the admin can fix. The tool shows its message. */
export class DocumentError extends Error {}

// A rule is a numbered line: "3. Credit is due in 30 days" or "3) ...".
const RULE = /^\s*\d{1,3}[.)]\s+(\S.*)$/;

/**
 * Splits a document into one passage per numbered rule, each with its line number.
 * Headings and blank lines are skipped. One rule per passage keeps a match, its
 * citation and the answer about the same thing (lesson 19.13).
 */
export function splitIntoPassages(text: string): Passage[] {
  if (text.length > DOCUMENT_MAX_CHARS) {
    throw new DocumentError(`The document is ${text.length} characters; the most is ${DOCUMENT_MAX_CHARS}. Split it into smaller documents, such as one per topic.`);
  }
  const passages: Passage[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    if (!RULE.test(raw)) return;
    const content = raw.trim();
    if (content.length > RULE_MAX_CHARS) {
      throw new DocumentError(`The rule on line ${index + 1} is ${content.length} characters; the most is ${RULE_MAX_CHARS}. Split it into two rules.`);
    }
    passages.push({ line: index + 1, content });
  });
  if (passages.length === 0) {
    throw new DocumentError('The document has no numbered rules. Write each rule on its own line, starting with its number, such as "1. Orders over 100,000 PKR get 5% off."');
  }
  if (passages.length > RULES_MAX) throw new DocumentError(`The document has ${passages.length} rules; the most is ${RULES_MAX}. Split it into smaller documents.`);
  return passages;
}

/**
 * The text that gets embedded for a passage: the document's title, then the rule.
 * The title gives a short rule its topic ("Returns: 2. Opened items ...").
 */
export function passageText(title: string, passage: Passage): string {
  return `${title}: ${passage.content}`;
}

/**
 * Replaces one document for the company, all in the caller's transaction: either
 * the new version is complete, or the old one stays. Returns the new version.
 */
export async function replaceDocument(
  tx: Tx,
  orgId: string,
  doc: { documentId: string; title: string; updatedBy: string },
  passages: Passage[],
  vectors: number[][],
): Promise<number> {
  if (passages.length !== vectors.length) throw new Error("One vector per passage is needed.");
  const { rows } = await tx.query<{ version: number }>(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE
       SET title = excluded.title, version = policy_documents.version + 1, updated_at = now(), updated_by = excluded.updated_by
     RETURNING version`,
    [orgId, doc.documentId, doc.title, doc.updatedBy],
  );
  await tx.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
  // One statement for all rules: the rows arrive as one JSON value.
  const rowsJson = JSON.stringify(passages.map((p, i) => ({ line: p.line, content: p.content, embedding: toSqlVector(vectors[i]!) })));
  await tx.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
     SELECT $1, $2, r.line, r.content, r.embedding::vector FROM jsonb_to_recordset($3::jsonb) AS r(line int, content text, embedding text)`,
    [orgId, doc.documentId, rowsJson],
  );
  return rows[0]!.version;
}

// ------------------------------------------------------------------- searching

export const citedPassageSchema = z.object({
  document: z.string().describe("The document's short name, to cite, such as discounts."),
  title: z.string().describe("The document's title."),
  line: z.number().int().describe("The line of the document the rule is on, to cite."),
  text: z.string().describe("The rule, word for word."),
  similarity: z.number().describe("How close the rule is to the question, from 0 to 1. Higher is closer."),
});

export const policySearchOutput = z.object({
  abstained: z.boolean().describe("True when no rule was close enough: then say the company's policies don't cover the question."),
  passages: z.array(citedPassageSchema).describe("Up to three rules, closest first. Empty when abstained."),
  threshold: z.number().describe("The lowest similarity accepted as an answer."),
  message: z.string().describe("What to do with this result."),
});
export type PolicySearchResult = z.infer<typeof policySearchOutput>;

/** How many passages a search returns at most. */
export const TOP_K = 3;

/**
 * The company's closest rules to the question. Below the threshold it abstains:
 * the nearest wrong rule is worse than an honest "not covered" (lesson 19.15).
 */
/** The policy search, exported so scripts/explain-search.ts can EXPLAIN exactly this query. */
export const POLICY_SEARCH_SQL = `SELECT p.document_id, d.title, p.line, p.content, 1 - (p.embedding <=> $2::vector) AS similarity
     FROM policy_passages p
     JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector, p.document_id, p.line
     LIMIT ${TOP_K}`;

export async function searchPolicies(tx: Tx, orgId: string, questionVector: number[], threshold: number): Promise<PolicySearchResult> {
  // ORDER BY the distance itself (<=>). The tie-breakers keep results stable;
  // scripts/explain-search.ts shows what they cost an index.
  const { rows } = await tx.query<{ document_id: string; title: string; line: number; content: string; similarity: number }>(POLICY_SEARCH_SQL, [
    orgId,
    toSqlVector(questionVector),
  ]);
  const passages = rows
    .map((r) => ({ document: r.document_id, title: r.title, line: r.line, text: r.content, similarity: Math.round(Number(r.similarity) * 1000) / 1000 }))
    .filter((p) => p.similarity >= threshold);
  if (passages.length === 0) {
    return {
      abstained: true,
      passages: [],
      threshold,
      message:
        rows.length === 0
          ? "This company has no policy documents yet. Tell the user the policies don't cover this, and that an admin can add documents."
          : "No rule in this company's policies is close enough to the question. Tell the user plainly that the company's policies don't cover it, and suggest they ask a manager. Don't answer from general knowledge.",
    };
  }
  return {
    abstained: false,
    passages,
    threshold,
    message: "Answer only from these rules, and cite each one you use as (document, line), for example (discounts, line 4). If they don't fully answer the question, say what is missing.",
  };
}

export const productMatchSchema = z.object({
  name: z.string(),
  category: z.string(),
  listPricePkr: z.number(),
  description: z.string().describe("The catalog description the match is based on, to quote."),
  similarity: z.number().describe("How close the description is to the request, from 0 to 1."),
});

export const findProductsOutput = z.object({
  abstained: z.boolean().describe("True when no product is close enough to the request."),
  products: z.array(productMatchSchema).describe("Closest first. Empty when abstained."),
  message: z.string(),
});
export type FindProductsResult = z.infer<typeof findProductsOutput>;

/** Products whose descriptions are closest in meaning to the request. */
export async function findProducts(tx: Tx, orgId: string, requestVector: number[], threshold: number, limit: number): Promise<FindProductsResult> {
  const { rows } = await tx.query<{ name: string; category: string; list_price: string; description: string; similarity: number }>(
    `SELECT p.name, c.name AS category, p.list_price, p.description, 1 - (p.description_embedding <=> $2::vector) AS similarity
     FROM products p
     JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
     ORDER BY p.description_embedding <=> $2::vector, p.name
     LIMIT $3`,
    [orgId, toSqlVector(requestVector), limit],
  );
  const products = rows
    .map((r) => ({ name: r.name, category: r.category, listPricePkr: Number(r.list_price), description: r.description, similarity: Math.round(Number(r.similarity) * 1000) / 1000 }))
    .filter((p) => p.similarity >= threshold);
  if (products.length === 0) {
    return {
      abstained: true,
      products: [],
      message:
        rows.length === 0
          ? "This company's products have no descriptions to search yet. Tell the user, and suggest list_orders or answer_business_question to find products by name."
          : "No product in this company's catalog is close enough to the request. Tell the user the catalog has nothing that fits; don't suggest products from general knowledge.",
    };
  }
  // Similar is not the same as right: the eval showed a dish-washing bar scoring
  // 0.589 for "something for frying food". So the model checks each description.
  return {
    abstained: false,
    products,
    message:
      "These are the closest products by meaning, and some may not fit. Recommend only those whose description really matches the request, quote the description you relied on, and leave out the rest. If none fits, say so.",
  };
}
