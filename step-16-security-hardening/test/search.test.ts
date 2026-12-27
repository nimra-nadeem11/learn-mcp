import { beforeAll, describe, expect, it } from "vitest";
import { parseProductDefaults, report, reportProducts, score, scoreProducts, type ProductQuestion, type Question } from "../evals/evaluate.ts";
import productSet from "../evals/products.json";
import baselines from "../evals/baseline.json";
import questionSet from "../evals/retrieval.json";
import { loadCompany } from "../scripts/load-company.ts";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { DIMENSIONS, THRESHOLDS, checkVectors, testEmbed, testEmbedOne, toSqlVector } from "../src/embedding";
import { DocumentError, splitIntoPassages } from "../src/policies";
import { asRole, setCompany } from "./admin";
import { addMember, callConfirmed as callTool, connect, rpc, signUp, type User } from "./helpers";
// Step 16: destructive tools ask first; callConfirmed answers yes the way a client
// without elicitation does (test/confirm.test.ts tests the asking itself).
import { policySet, productMigration } from "./policy-docs";

// Two companies on the shared tier, loaded with the SAME function `npm run embed`
// uses, but with the offline test embedder: the distributor's rules and the
// retailer's (whose discount limit is lower).
let distributor: User;
let retailer: User;
let distributorToken = "";
let retailerToken = "";

beforeAll(async () => {
  distributor = await signUp("Policy Distributor");
  retailer = await signUp("Policy Retailer");
  for (const [user, set] of [[distributor, "distributor"], [retailer, "retailer"]] as const) {
    await asRole("stockroom_owner", async (c) => {
      await seedCompany(c, user.personalOrgId);
      await loadCompany(c, user.personalOrgId, policySet(set), testEmbed);
    });
  }
  distributorToken = await connect(distributor);
  retailerToken = await connect(retailer);
});

const search = async (token: string, question: string) => (await callTool(token, "search_sales_policy", { question })).result;

describe("passages", () => {
  it("are one per numbered rule, each with the line it is on", () => {
    const passages = splitIntoPassages("# Returns\n\n1. First rule.\nA note that is not a rule.\n2) Second rule.\n");
    expect(passages).toEqual([
      { line: 3, content: "1. First rule." },
      { line: 5, content: "2) Second rule." },
    ]);
  });

  it("refuse a document with no numbered rules, or one that is too large", () => {
    expect(() => splitIntoPassages("Just some text.")).toThrow(DocumentError);
    expect(() => splitIntoPassages("1. x\n".repeat(5_000))).toThrow(/characters/);
    expect(() => splitIntoPassages("1. x\n".repeat(61))).toThrow(/61 rules/);
  });
});

describe("embeddings", () => {
  it("always have 1,024 numbers, and the same text always gives the same vector", async () => {
    const [a, b] = await testEmbed(["Can I give 15% off?", "Can I give 15% off?"]);
    expect(a).toHaveLength(DIMENSIONS);
    expect(a).toEqual(b);
  });

  it("fail loudly when a model returns the wrong number of numbers", () => {
    expect(() => checkVectors([new Array(768).fill(0.1)], 1)).toThrow(/768 numbers/);
    expect(() => checkVectors([], 1)).toThrow(/0 vectors/);
    expect(() => checkVectors([[...new Array(1023).fill(0), Number.NaN]], 1)).toThrow();
  });

  it("can't be stored with the wrong dimensions: the column is vector(1024)", async () => {
    const attempt = asRole(
      "stockroom_owner",
      async (c) => {
        await setCompany(c, distributor.personalOrgId);
        await c.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'discounts', 99, 'x', $2::vector)", [
          distributor.personalOrgId,
          toSqlVector(new Array(768).fill(0.1)),
        ]);
      },
      { keep: false },
    );
    await expect(attempt).rejects.toMatchObject({ code: "22000" });
  });
});

describe("search_sales_policy", () => {
  it("answers a question in the user's own words with a cited rule", async () => {
    const result = await search(distributorToken, "Can I give a brand-new shop 15% off their first order?");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.abstained).toBe(false);
    expect(result.structuredContent.passages[0]).toMatchObject({ document: "discounts", line: 4 });
    expect(result.structuredContent.passages.length).toBeLessThanOrEqual(3);
    expect(result.content[0].text).toContain("(discounts, line 4");
  });

  it("gives each company its own rule for the same question", async () => {
    const question = "Can I give a brand-new shop 15% off their first order?";
    const mine = (await search(distributorToken, question)).structuredContent.passages[0].text as string;
    const theirs = (await search(retailerToken, "Can I give a brand-new loyalty member 15% off?")).structuredContent.passages[0].text as string;
    expect(mine).toContain("at most 5%");
    expect(theirs).toContain("2% off");
  });

  it("abstains, with no passages, when the policies don't cover the question", async () => {
    const result = await search(distributorToken, "What is the best month to plant wheat in Punjab?");
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.content[0].text).toMatch(/don't cover/);
  });

  it("abstains for a company that has no documents yet", async () => {
    const empty = await signUp("No Policies Yet");
    const result = await search(await connect(empty), "Can I give 15% off?");
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.structuredContent.message).toMatch(/no policy documents yet/);
  });

  it("takes only a question: no company, no threshold", async () => {
    for (const args of [{ question: "Discounts?", orgId: retailer.personalOrgId }, { question: "Discounts?", threshold: 0 }, { question: "" }]) {
      const reply = await callTool(distributorToken, "search_sales_policy", args);
      expect(reply.error ?? reply.result.isError, JSON.stringify(args)).toBeTruthy();
    }
  });
});

describe("find_products", () => {
  it("finds a product by what it is for, with the description it matched", async () => {
    const { structuredContent } = (await callTool(distributorToken, "find_products", { request: "something for frying food" })).result;
    expect(structuredContent.abstained).toBe(false);
    expect(structuredContent.products[0].category).toBe("Cooking Oil");
    expect(structuredContent.products[0].description).toMatch(/frying/);
  });

  it("abstains when nothing in the catalog fits", async () => {
    const { structuredContent } = (await callTool(distributorToken, "find_products", { request: "zzz qqq xyzzy" })).result;
    expect(structuredContent).toMatchObject({ abstained: true, products: [] });
  });
});

describe("add_policy_document", () => {
  const warranty = "# Warranty\n\n1. Kettles and irons carry a one-year replacement warranty from the date on the invoice.\n";

  it("lets an admin add a document that search finds at once, and replaces it as a new version", async () => {
    const first = await callTool(distributorToken, "add_policy_document", { documentId: "warranty", title: "Warranty", text: warranty });
    expect(first.result.structuredContent).toEqual({ documentId: "warranty", title: "Warranty", version: 1, rules: 1 });
    const found = await search(distributorToken, "Is there a warranty on kettles and irons?");
    expect(found.structuredContent.passages[0]).toMatchObject({ document: "warranty", line: 3 });

    const second = await callTool(distributorToken, "add_policy_document", {
      documentId: "warranty",
      title: "Warranty",
      text: "# Warranty\n\n1. Kettles carry a six-month warranty.\n2. Irons carry no warranty.\n",
    });
    expect(second.result.structuredContent).toMatchObject({ version: 2, rules: 2 });
    const rules = await asRole("stockroom_owner", async (c) => {
      await setCompany(c, distributor.personalOrgId);
      return (await c.query("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'warranty' ORDER BY line", [distributor.personalOrgId])).rows;
    });
    expect(rules.map((r) => r.content)).toEqual(["1. Kettles carry a six-month warranty.", "2. Irons carry no warranty."]);
  });

  it("refuses a member, and changes nothing", async () => {
    const member = await signUp("Policy Member");
    await addMember(member, distributor.personalOrgId, "member");
    const token = await connect(member, distributor.personalOrgId);
    const reply = await callTool(token, "add_policy_document", { documentId: "discounts", title: "Discounts", text: "1. Everything is free." });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toMatch(/Forbidden \(403\)/);
    expect((await search(distributorToken, "Is everything free?")).content[0].text).not.toContain("Everything is free");
    // A member may still search.
    expect((await search(token, "Can I give a brand-new shop 15% off their first order?")).structuredContent.abstained).toBe(false);
  });

  it("says clearly what is wrong with a document without rules, or one that is too large", async () => {
    const noRules = await callTool(distributorToken, "add_policy_document", { documentId: "notes", title: "Notes", text: "We are friendly." });
    expect(noRules.result.isError).toBe(true);
    expect(noRules.result.content[0].text).toMatch(/no numbered rules.*Nothing was changed/);
    const tooLarge = await callTool(distributorToken, "add_policy_document", { documentId: "big", title: "Big", text: "1. x\n".repeat(5_000) });
    expect(tooLarge.error ?? tooLarge.result.isError).toBeTruthy();
  });

  it("is marked as replacing data, and the search tools as read-only", async () => {
    const tools = (await rpc(distributorToken, "tools/list", {})).result.tools as { name: string; annotations: Record<string, boolean> }[];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(byName.search_sales_policy).toMatchObject({ readOnlyHint: true });
    expect(byName.find_products).toMatchObject({ readOnlyHint: true });
    expect(byName.add_policy_document).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe("the retrieval question set (CI)", () => {
  it("doesn't score below evals/baseline.json with the test embedder", async () => {
    const scored = await score(questionSet.questions as Question[], { distributor: policySet("distributor"), retailer: policySet("retailer") }, testEmbed);
    const r = report(scored, THRESHOLDS.test.policy);
    expect(r.answerable).toBe(10);
    expect(r.offTopic).toBe(3);
    expect(r.foundInTop3, r.misses.join("\n")).toBeGreaterThanOrEqual(baselines.test.foundInTop3);
    expect(r.abstainedCorrectly, r.misses.join("\n")).toBeGreaterThanOrEqual(baselines.test.abstainedCorrectly);
  });

  it("expects lines that really are rules in the policies", () => {
    for (const q of questionSet.questions as Question[]) {
      if (q.expect === "abstain") continue;
      const { document, line } = q.expect;
      const doc = policySet(q.company as "distributor" | "retailer").find((d) => d.documentId === document);
      expect(doc, q.question).toBeDefined();
      expect(splitIntoPassages(doc!.text).map((p) => p.line), q.question).toContain(line);
    }
  });

  it("the product set doesn't score below evals/baseline.json with the test embedder", async () => {
    const products = parseProductDefaults(productMigration);
    expect(products).toHaveLength(15);
    const r = reportProducts(await scoreProducts(productSet.questions as ProductQuestion[], products, testEmbed), THRESHOLDS.test.product);
    expect(r.answerable).toBe(7);
    expect(r.offTopic).toBe(2);
    expect(r.found, r.misses.join("\n")).toBeGreaterThanOrEqual(baselines.products.test.found);
    expect(r.abstainedCorrectly, r.misses.join("\n")).toBeGreaterThanOrEqual(baselines.products.test.abstainedCorrectly);
    expect(r.unrelatedShown, r.misses.join("\n")).toBeLessThanOrEqual(baselines.products.test.maxUnrelatedShown);
  });

  it("names only products the catalogue really has", () => {
    const names = parseProductDefaults(productMigration).map((p) => p.name);
    for (const q of productSet.questions as ProductQuestion[]) if (q.expect !== "abstain") for (const n of q.expect) expect(names, q.question).toContain(n);
  });

  it("the test embedder is deterministic, so CI gives the same numbers every run", () => {
    expect(testEmbedOne("returns")).toEqual(testEmbedOne("returns"));
  });
});
