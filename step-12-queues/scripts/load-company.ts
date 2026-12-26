// Loading one company's policies and product descriptions: the part of
// `npm run embed` that talks to the database. No files and no network here (the
// embedder is passed in), so the tests run the very same code.

import type pg from "pg";
import type { Embedder } from "../src/embedding.ts";
import { passageText, replaceDocument, splitIntoPassages } from "../src/policies.ts";
import { actAs } from "./seed-my-company.ts";

type SqlClient = Pick<pg.Client, "query">;

export interface PolicyDocument {
  documentId: string;
  title: string;
  text: string;
}

/** The document's title is its first "# " heading. */
export function toDocument(documentId: string, text: string): PolicyDocument {
  const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? documentId;
  return { documentId, title, text };
}

/**
 * Loads one company: copies the sample product descriptions into its products,
 * embeds them and the policies, and stores everything. Call it inside a
 * transaction on the company's own database. The tests call it too.
 */
export async function loadCompany(client: SqlClient, orgId: string, documents: PolicyDocument[], embed: Embedder): Promise<{ products: number; rules: number }> {
  await actAs(client, orgId);
  const { rows: own } = await client.query("SELECT 1 FROM products WHERE org_id = $1 LIMIT 1", [orgId]);
  if (own.length === 0) throw new Error(`Company ${orgId} has no products in this database. Seed it first (npm run db:seed or db:provision-dedicated).`);

  // The sentences from migration 0009, copied into this company's own rows.
  await client.query(
    `UPDATE products p SET description = d.description
     FROM product_description_defaults d WHERE p.org_id = $1 AND p.name = d.product_name AND p.description IS NULL`,
    [orgId],
  );
  const { rows: products } = await client.query<{ product_id: number; description: string }>(
    "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
    [orgId],
  );
  const productVectors = await embed(products.map((p) => p.description));
  for (const [i, p] of products.entries()) {
    await client.query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2", [orgId, p.product_id, `[${productVectors[i]!.join(",")}]`]);
  }

  let rules = 0;
  for (const doc of documents) {
    const passages = splitIntoPassages(doc.text);
    const vectors = await embed(passages.map((p) => passageText(doc.title, p)));
    await replaceDocument(client, orgId, { documentId: doc.documentId, title: doc.title, updatedBy: "embed-script" }, passages, vectors);
    rules += passages.length;
  }
  return { products: products.length, rules };
}
