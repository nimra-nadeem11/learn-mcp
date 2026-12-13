import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "./identity";
import { MEMBERS_MAX, listCompanyMembers, memberSchema } from "./members";
import {
  COMPARISONS,
  QUESTIONS,
  answerBusinessQuestion,
  answerOutput,
  compareDesigns,
  compareOutput,
  describeSchema,
  schemaOutput,
  type Row,
} from "./sales";

// One schema per input and output: Zod gives the TypeScript type, the runtime
// check and the JSON Schema the client shows the model.

const isoDate = z.iso.date();

const describeSchemaInput = z.object({});

const answerInput = z.object({
  question: z
    .enum(QUESTIONS)
    .describe(
      [
        "Which question to answer:",
        "monthly_revenue (revenue and orders per month),",
        "top_products (products by revenue),",
        "best_customers (customers by revenue),",
        "revenue_by_category,",
        "revenue_by_city (by the customer's city),",
        "average_order_value (average, smallest and largest order),",
        "repeat_customers (customers by number of orders),",
        "slow_moving_products (fewest units sold),",
        "price_history (prices charged per product against today's catalog price),",
        "inactive_customers (longest time since their last order).",
      ].join(" "),
    ),
  from: isoDate.optional().describe("First day to include, as YYYY-MM-DD, for example 2026-07-01. Leave out for all history."),
  to: isoDate.optional().describe("Last day to include, as YYYY-MM-DD, for example 2026-09-30. Leave out for all history."),
  limit: z.number().int().min(1).max(20).default(5).describe("How many rows to return for ranked questions, from 1 to 20. Defaults to 5."),
});

const compareInput = z.object({
  question: z
    .enum(COMPARISONS)
    .describe(
      "Which comparison to run: customer_cities (customers whose city differs between rows of the old sheet), product_categories (products filed under two category names) or revenue_by_category (totals the old sheet gets wrong because some cells hold several products).",
    ),
});

const listMembersInput = z.object({});
const listMembersOutput = z.object({
  members: z.array(memberSchema).describe(`The people in the user's company, oldest member first, at most ${MEMBERS_MAX}.`),
});

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** A recoverable tool error: the model reads the text and can try again. */
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * When Neon can't be reached, say so plainly and log the detail for us. The
 * driver's message can include the host name, so it never goes to the model.
 */
function databaseError(error: unknown) {
  console.error("Sales database error:", error instanceof Error ? error.message : error);
  return toolError("The Stockroom sales database didn't answer just now. Wait a few seconds and try the same call again.");
}

/** A few rows as plain text lines, for the short summary next to the structured result. */
function asLines(rows: Row[], max = 20): string {
  if (rows.length === 0) return "(no rows)";
  return rows
    .slice(0, max)
    .map((row) => `- ${Object.entries(row).map(([k, v]) => `${k}: ${v}`).join(", ")}`)
    .join("\n");
}

/**
 * The factory createMcpHandler calls on EVERY request. It builds a fresh
 * McpServer, so nothing from one request (or one user) can leak into another.
 * The sales data lives in Neon, never in this Worker's memory.
 *
 * `identity` is the verified caller: user, company and current role, built by
 * src/index.ts from the access token and D1. Every tool scopes its data to
 * identity.orgId, and no tool takes a user or company ID as input.
 */
export function createServer(identity: Identity): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.6.0" });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes the Stockroom sales database: its five tables (customers, categories, products, orders, order_items), their columns, primary and foreign keys and other rules, and how many rows the user's company has in each. Use this when the user asks how their sales data is organised, what a table or column means, or why the design looks the way it does. It reads the design, not the sales figures: for figures, use answer_business_question.",
      inputSchema: describeSchemaInput,
      outputSchema: schemaOutput,
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const result = await describeSchema(identity.orgId);
        const text = result.tables
          .map((t) => `${t.name} (${t.rowsInYourCompany} rows): ${t.description}\n  columns: ${t.columns.map((c) => c.name).join(", ")}`)
          .join("\n");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about the user's company's sales, such as revenue per month, top products, best customers or revenue by city, optionally for a date range. Use this whenever the user asks about their sales figures, customers or products. Pick the closest question from the list; if none fits, tell the user which questions you can answer. Amounts are in Pakistani rupees (PKR).",
      inputSchema: answerInput,
      outputSchema: answerOutput,
      annotations: READ_ONLY,
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The start date ${from} is after the end date ${to}. Swap them, or leave one out, and try again.`);
      }
      try {
        const result = await answerBusinessQuestion(identity.orgId, question, { from: from ?? null, to: to ?? null, limit });
        const range = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : "";
        const text = `${result.title}${range}:\n${asLines(result.rows)}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the database",
      description:
        "Runs the same question against the user's original flat sales spreadsheet (one row per order line, with customer and product details repeated) and against the normalized database, and lists what the spreadsheet gets wrong: a customer with two cities, a product under two category names, or totals that miss orders typed with several products in one cell. Use this when the user asks why the old spreadsheet gave odd answers, or why the database was normalized.",
      inputSchema: compareInput,
      outputSchema: compareOutput,
      annotations: READ_ONLY,
    },
    async ({ question }) => {
      try {
        const result = await compareDesigns(identity.orgId, question);
        const text = [
          `Flat spreadsheet: ${result.flat.explanation}\n${asLines(result.flat.rows, 10)}`,
          `Normalized database: ${result.normalized.explanation}\n${asLines(result.normalized.rows, 10)}`,
          `Differences:\n${result.differences.map((d) => `- ${d}`).join("\n")}`,
        ].join("\n\n");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the user's Stockroom company with their name, email, role (admin or member) and the date they joined. Only company admins may use it; for anyone else it returns an error that says so. Use this when an admin asks who is in their company or team.",
      inputSchema: listMembersInput,
      outputSchema: listMembersOutput,
      annotations: READ_ONLY,
    },
    async () => {
      // The role check runs on EVERY call, on the server. Hiding a tool from a
      // list would not stop a direct call, and the role is the one read from D1
      // on this request, so a demoted admin loses access straight away.
      if (identity.role !== "admin") {
        return toolError(
          "Forbidden (403): only admins of your Stockroom company can list its members, and your role is member. Ask an admin of your company if you need the list.",
        );
      }
      const members = await listCompanyMembers(identity.orgId);
      const lines = members.map((m) => `- ${m.name} <${m.email}>, ${m.role}`);
      return {
        content: [{ type: "text", text: `${members.length} member(s) in your company:\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    },
  );

  return server;
}
