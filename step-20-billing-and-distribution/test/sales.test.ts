import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { asRole } from "./admin";
import { addMember, callTool, connect, rpc, signUp, type User } from "./helpers";

// The sales tools, called the way Claude or ChatGPT calls them: signed
// in through the real OAuth flow, against the test Postgres (never a mock).

let seeded: User; // a company with a copy of the demo sales data
let seededToken = "";
let emptyToken = ""; // a company with no sales data at all

beforeAll(async () => {
  seeded = await signUp("Sales Seeded");
  await asRole("stockroom_owner", (client) => seedCompany(client, seeded.personalOrgId));
  seededToken = await connect(seeded);
  emptyToken = await connect(await signUp("Sales Empty"));
});

describe("tools/list", () => {
  it("offers the sales and company tools, and marks the ones that change something", async () => {
    const reply = await rpc(seededToken, "tools/list", {});
    const tools = reply.result.tools as { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean } }[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document", "add_to_draft", "answer_business_question", "approve_report", "bulk_import_orders", "cancel_sales_report", "clear_draft", "compare_designs", "confirm_report", "create_order", "describe_schema", "find_products", "generate_sales_report",
      "get_company_settings", "get_import_status", "get_my_plan", "get_report_status", "get_sales_summary", "invite_member", "list_company_members", "list_my_companies", "list_orders", "list_recent_events", "open_order_form", "remove_member",
      "search_sales_policy", "show_dashboard", "start_sales_report", "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      // Step 20: the plan and usage, and the upgrade (it starts a payment, so it is a writer).
      "upgrade_plan",
      "view_draft",
    ]);
    const writers = ["add_policy_document", "add_to_draft", "approve_report", "bulk_import_orders", "cancel_sales_report", "clear_draft", "confirm_report", "create_order", "generate_sales_report", "invite_member", "remove_member", "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings", "upgrade_plan"];
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(!writers.includes(tool.name));
    expect(tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name).sort()).toEqual(["add_policy_document", "cancel_sales_report", "clear_draft", "remove_member", "update_company_playbook", "update_company_settings"]);
    expect(tools.find((t) => t.name === "create_order")?.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
    // Step 11: adding to a draft twice adds twice; submitting a draft twice records one order.
    expect(tools.find((t) => t.name === "add_to_draft")?.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(tools.find((t) => t.name === "submit_draft")?.annotations).toMatchObject({ destructiveHint: false, idempotentHint: true });
    // Step 12: importing the same CSV twice imports it twice.
    expect(tools.find((t) => t.name === "bulk_import_orders")?.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
    // Step 13: each start is a new report; approving twice publishes once.
    expect(tools.find((t) => t.name === "start_sales_report")?.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(tools.find((t) => t.name === "approve_report")?.annotations).toMatchObject({ destructiveHint: false, idempotentHint: true });
    // Step 14: each generate is a new report (a new task); answering twice finds nothing waiting.
    expect(tools.find((t) => t.name === "generate_sales_report")?.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(tools.find((t) => t.name === "confirm_report")?.annotations).toMatchObject({ destructiveHint: false, idempotentHint: true });
    expect(tools.find((t) => t.name === "cancel_sales_report")?.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
  });
});

describe("schema portability", () => {
  it("never writes \`type\` as a list, which some clients refuse (they need anyOf)", async () => {
    const reply = await rpc(seededToken, "tools/list", {});
    const found: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (Array.isArray(node)) node.forEach((child, i) => walk(child, `${path}[${i}]`));
      else if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "type" && Array.isArray(value)) found.push(path);
          walk(value, `${path}.${key}`);
        }
      }
    };
    for (const tool of reply.result.tools) walk({ inputSchema: tool.inputSchema, outputSchema: tool.outputSchema }, tool.name);
    expect(found).toEqual([]);
  });
});

describe("describe_schema", () => {
  it("describes the five tables, their keys and the caller's row counts", async () => {
    const reply = await callTool(seededToken, "describe_schema", {});
    expect(reply.result.isError).toBeFalsy();
    const tables = reply.result.structuredContent.tables as { name: string; rowsInYourCompany: number; constraints: string[] }[];
    expect(tables.map((t) => t.name)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    const orders = tables.find((t) => t.name === "orders")!;
    expect(orders.rowsInYourCompany).toBe(158);
    expect(orders.constraints).toEqual(expect.arrayContaining([expect.stringContaining("FOREIGN KEY (org_id, customer_id)")]));
  });
});

describe("answer_business_question", () => {
  it("leaves totals by month, product and customer to get_sales_summary, which charts them", async () => {
    for (const question of ["monthly_revenue", "top_products", "best_customers"]) {
      const reply = await callTool(seededToken, "answer_business_question", { question });
      expect(reply.error ?? reply.result?.isError, question).toBeTruthy();
    }
  });

  it("get_sales_summary answers monthly revenue for the whole year", async () => {
    const reply = await callTool(seededToken, "get_sales_summary", { groupBy: "month" });
    const rows = reply.result.structuredContent.rows as { month: string; revenue_pkr: number }[];
    expect(rows).toHaveLength(12);
    expect(rows[0]!.month).toBe("2026-01");
    const total = rows.reduce((sum, r) => sum + r.revenue_pkr, 0);
    expect(total).toBeCloseTo(5_533_930, 2);
  });

  it("get_sales_summary ranks best customers and honours the limit and date range", async () => {
    const reply = await callTool(seededToken, "get_sales_summary", { groupBy: "customer", limit: 3, from: "2026-07-01", to: "2026-12-31" });
    const rows = reply.result.structuredContent.rows as { customer: string; revenue_pkr: number }[];
    expect(rows).toHaveLength(3);
    expect(rows[0]!.revenue_pkr).toBeGreaterThanOrEqual(rows[1]!.revenue_pkr);
  });

  it("shows the copy on purpose: Black Tea sold at three prices", async () => {
    const reply = await callTool(seededToken, "answer_business_question", { question: "price_history", limit: 20 });
    const tea = (reply.result.structuredContent.rows as { product: string; different_prices: number; catalog_price_pkr: number }[]).find(
      (r) => r.product === "Black Tea 950g",
    );
    expect(tea).toMatchObject({ different_prices: 3, catalog_price_pkr: 1750 });
  });

  it("answers every one of the seven questions without an error", async () => {
    const list = await rpc(seededToken, "tools/list", {});
    const questions = list.result.tools.find((t: { name: string }) => t.name === "answer_business_question").inputSchema.properties.question.enum as string[];
    expect(questions).toHaveLength(7);
    for (const question of questions) {
      const reply = await callTool(seededToken, "answer_business_question", { question });
      expect(reply.result.isError, question).toBeFalsy();
      expect(reply.result.structuredContent.rows.length, question).toBeGreaterThan(0);
    }
  });

  it("refuses SQL or an unknown question: only the enum is accepted", async () => {
    const reply = await callTool(seededToken, "answer_business_question", { question: "SELECT * FROM customers" });
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
  });

  it("gives a recoverable error when the dates are the wrong way round", async () => {
    const reply = await callTool(seededToken, "answer_business_question", { question: "revenue_by_city", from: "2026-12-01", to: "2026-01-01" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("after the end date");
  });
});

describe("compare_designs", () => {
  it("finds the customer with two cities in the flat sheet, and one in the database", async () => {
    const reply = await callTool(seededToken, "compare_designs", { question: "customer_cities" });
    const result = reply.result.structuredContent;
    expect(result.flat.rows).toEqual([expect.objectContaining({ customer: "Rehman Traders", city_count: 2 })]);
    expect(result.normalized.rows).toEqual([{ customer: "Rehman Traders", city: "Hyderabad" }]);
  });

  it("shows the flat sheet's revenue total is short because of multi-product cells", async () => {
    const reply = await callTool(seededToken, "compare_designs", { question: "revenue_by_category" });
    const result = reply.result.structuredContent;
    expect(result.differences[0]).toMatch(/^10 flat rows hold several products/);
    expect(result.differences.join(" ")).toContain("Drinks");
  });
});

describe("tenant isolation", () => {
  it("gives a company with no sales data empty answers, never another company's", async () => {
    const schema = await callTool(emptyToken, "describe_schema", {});
    for (const table of schema.result.structuredContent.tables) expect(table.rowsInYourCompany).toBe(0);
    const best = await callTool(emptyToken, "answer_business_question", { question: "repeat_customers" });
    expect(best.result.structuredContent.rows).toEqual([]);
    const compare = await callTool(emptyToken, "compare_designs", { question: "customer_cities" });
    expect(compare.result.structuredContent.flat.rows).toEqual([]);
  });

  it("follows the company in the token when a user belongs to two companies", async () => {
    const helper = await signUp("Two-company helper");
    await addMember(helper, seeded.personalOrgId, "member");
    const inSeeded = await connect(helper, seeded.personalOrgId);
    const inOwn = await connect(helper, helper.personalOrgId);

    const there = await callTool(inSeeded, "answer_business_question", { question: "repeat_customers" });
    expect(there.result.structuredContent.rows.length).toBeGreaterThan(0);
    const own = await callTool(inOwn, "answer_business_question", { question: "repeat_customers" });
    expect(own.result.structuredContent.rows).toEqual([]);
  });
});
