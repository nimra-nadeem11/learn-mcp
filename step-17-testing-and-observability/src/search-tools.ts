import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { embed, embedderName } from "./ai";
import { THRESHOLDS } from "./embedding";
import {
  DOCUMENT_MAX_CHARS,
  DocumentError,
  findProducts,
  findProductsOutput,
  passageText,
  policySearchOutput,
  replaceDocument,
  searchPolicies,
  splitIntoPassages,
} from "./policies";
import { forTenant } from "./router";
import type { TenantContext } from "./tenant";
import { adminsOnly, toolError, toolFailure } from "./tool-errors";
import { quoted, withDataNotice } from "./untrusted";
import { NEEDS_WRITE } from "./scopes";
import { confirmFirst, confirmationTokenInput, type ConfirmDeps } from "./confirm";
import { overSearchLimit, overWriteLimit } from "./rate-limit";

// Search by meaning (step 8). The question is embedded with the same model as the
// passages, then compared inside forTenant(): the company comes from the verified
// token, so a search can only ever reach the signed-in company's own documents,
// in whichever database the router sends it to.

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// It replaces the previous version of a document, so a client should ask first.
// Sending the same document again leaves the same rules (the version goes up).
const REPLACES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

const searchInput = z.strictObject({
  question: z
    .string()
    .trim()
    .min(3)
    .max(500)
    .describe("The user's question in their own words, for example: Can I give a new customer 15% off?"),
});

const findProductsInput = z.strictObject({
  request: z.string().trim().min(3).max(300).describe("What the user is looking for, described in their own words, for example: something to keep vaccines cold."),
  limit: z.number().int().min(1).max(10).default(5).describe("How many products to return at most, from 1 to 10. Defaults to 5."),
});

const addDocumentInput = z.strictObject({
  documentId: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,59}$/)
    .describe("A short name for the document, in lowercase letters, digits and dashes, such as discounts or returns. Using an existing name replaces that document."),
  title: z.string().trim().min(1).max(200).describe("The document's title, such as Discount policy."),
  text: z
    .string()
    .min(1)
    .max(DOCUMENT_MAX_CHARS)
    .describe(`The whole document, with each rule on its own line starting with its number, such as "1. ...". At most ${DOCUMENT_MAX_CHARS} characters and 60 rules.`),
  confirmationToken: confirmationTokenInput,
});

export function registerSearchTools(server: McpServer, tenant: TenantContext, deps: ConfirmDeps): void {
  const thresholds = THRESHOLDS[embedderName()];

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the company's sales policies",
      description:
        "Searches the user's company's own sales policies (discounts, returns, credit terms and any documents an admin added) by meaning, and returns up to three rules with their document and line. Use this for any question about what the company allows or requires, even when the user's words differ from the policy's. Answer only from the returned rules and cite each one you use as (document, line). If the result says abstained, tell the user plainly that the company's policies don't cover the question; never answer it from general knowledge. Not for company settings (large-order threshold, monthly sales target, currency, financial year): use get_company_settings.",
      inputSchema: searchInput,
      outputSchema: policySearchOutput,
      annotations: READ_ONLY,
    },
    async ({ question }) => {
      const limited = await overSearchLimit(tenant, "search_sales_policy");
      if (limited) return limited;
      try {
        const [vector] = await embed([question]);
        const result = await forTenant(tenant, (tx) => searchPolicies(tx, tenant.orgId, vector!, thresholds.policy));
        // Step 16: a policy rule is text an admin wrote; quoted, behind the data notice.
        const lines = result.passages.map((p) => `- (${p.document}, line ${p.line}, similarity ${p.similarity}) ${quoted(p.text)}`);
        const text = result.abstained ? `Abstained: ${result.message}` : withDataNotice(`${lines.join("\n")}\n${result.message}`);
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("search_sales_policy", tenant, error);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by what they are for",
      description:
        "Finds products in the user's company's catalog whose descriptions match what the user needs, by meaning, such as 'something for frying' or 'a snack for lunch boxes'. Returns each product's name, category, list price in PKR and the description it matched. Recommend only the returned products, and quote the description you relied on. If the result says abstained, tell the user the catalog has nothing that fits. To find a product by its exact name, use list_orders or answer_business_question instead.",
      inputSchema: findProductsInput,
      outputSchema: findProductsOutput,
      annotations: READ_ONLY,
    },
    async ({ request, limit }) => {
      const limited = await overSearchLimit(tenant, "find_products");
      if (limited) return limited;
      try {
        const [vector] = await embed([request]);
        const result = await forTenant(tenant, (tx) => findProducts(tx, tenant.orgId, vector!, thresholds.product, limit));
        const lines = result.products.map((p) => `- ${quoted(p.name)} (${p.category}, ${p.listPricePkr.toLocaleString("en-US")} PKR, similarity ${p.similarity}): ${quoted(p.description)}`);
        const text = result.abstained ? `Abstained: ${result.message}` : withDataNotice(`${lines.join("\n")}\n${result.message}`);
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("find_products", tenant, error);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Adds a policy document to the user's company, or replaces the one with the same documentId, so that search_sales_policy can find its rules. Only company admins may use it; for anyone else it returns an error that says so. The document must have each rule on its own numbered line. Use this only when the user clearly asks to add or update a policy, and confirm the text with them first, because it replaces the previous version.",
      inputSchema: addDocumentInput,
      outputSchema: z.object({
        documentId: z.string(),
        title: z.string(),
        version: z.number().int().describe("1 for a new document, higher each time it is replaced."),
        rules: z.number().int().describe("How many rules were stored, one passage each."),
      }),
      annotations: REPLACES,
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ documentId, title, text, confirmationToken }, ctx) => {
      const refused = adminsOnly(tenant, "add or replace policy documents");
      if (refused) return refused;
      // Step 16: saving under an existing name replaces that document for everyone, and
      // the old rules are not kept, so the admin types the document's name to confirm.
      const unconfirmed = await confirmFirst({
        ...deps, tenant, ctx, tool: "add_policy_document", args: { documentId, title, text, confirmationToken },
        summary: `This saves "${title}" as the policy document "${documentId}" for your whole company. If a document called "${documentId}" already exists, it is replaced and its old rules are not kept.`,
        typeToConfirm: documentId,
      });
      if (unconfirmed) return unconfirmed;
      // Counted only once the user has confirmed: asking changes nothing.
      const limited = await overWriteLimit(tenant, "add_policy_document");
      if (limited) return limited;
      let passages;
      try {
        passages = splitIntoPassages(text);
      } catch (error) {
        if (error instanceof DocumentError) return toolError(`${error.message} Nothing was changed.`);
        throw error;
      }
      try {
        // Embed BEFORE opening the transaction: no database connection waits on the model.
        const vectors = await embed(passages.map((p) => passageText(title, p)));
        const version = await forTenant(tenant, (tx) => replaceDocument(tx, tenant.orgId, { documentId, title, updatedBy: tenant.userId }, passages, vectors));
        const result = { documentId, title, version, rules: passages.length };
        return { content: [{ type: "text", text: `${title} (${documentId}) is saved as version ${version}, with ${passages.length} rules. search_sales_policy can find them now.` }], structuredContent: result };
      } catch (error) {
        return toolFailure("add_policy_document", tenant, error);
      }
    },
  );
}
