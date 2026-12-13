import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import type { Identity } from "./identity";
import { MEMBERS_MAX, listCompanyMembers, memberSchema } from "./members";
import { PAGE_MAX, RecoverableError, createOrder, createOrderOutput, listOrders, listOrdersOutput } from "./orders";
import {
  COMPARISONS,
  GROUPINGS,
  QUESTIONS,
  answerBusinessQuestion,
  answerOutput,
  compareDesigns,
  compareOutput,
  describeSchema,
  salesSummary,
  schemaOutput,
  summaryOutput,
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

const listOrdersInput = z.object({
  from: isoDate.optional().describe("Only orders on or after this day, YYYY-MM-DD. Leave out for no start."),
  to: isoDate.optional().describe("Only orders on or before this day, YYYY-MM-DD. Leave out for no end."),
  customer: z.string().trim().min(1).max(100).optional().describe("Only orders from customers whose name contains this text, for example Green Valley."),
  product: z.string().trim().min(1).max(100).optional().describe("Only orders that include a product whose name contains this text, for example Black Tea."),
  limit: z.number().int().min(1).max(PAGE_MAX).default(10).describe(`How many orders per page, from 1 to ${PAGE_MAX}. Defaults to 10.`),
  cursor: z.string().min(1).max(100).optional().describe("nextCursor from the previous page, exactly as returned, with the same filters. Leave out for the first page."),
});

const summaryInput = z.object({
  groupBy: z.enum(GROUPINGS).describe("What to total by: month (oldest first), product or customer (highest revenue first)."),
  from: isoDate.optional().describe("First day to include, YYYY-MM-DD. Leave out for all history."),
  to: isoDate.optional().describe("Last day to include, YYYY-MM-DD. Leave out for all history."),
  limit: z.number().int().min(1).max(50).default(12).describe("How many products or customers to return, from 1 to 50. Defaults to 12. At least 36 months are returned whatever the limit."),
});

// strictObject refuses inputs that aren't listed. A model that tries to send a
// price or a company gets an error, instead of believing it was used.
const createOrderInput = z.strictObject({
  customer: z.string().trim().min(1).max(100).describe("The customer's full name, as it appears in the company's customer list."),
  date: isoDate.optional().describe("The order date, YYYY-MM-DD, today or earlier. Leave out for today."),
  items: z
    .array(
      z.strictObject({
        product: z.string().trim().min(1).max(100).describe("The product's full name, as it appears in the catalog, for example Black Tea 950g."),
        quantity: z.number().int().min(1).max(10_000).describe("How many units, a whole number from 1 to 10000."),
      }),
    )
    .min(1)
    .max(20)
    .describe("The order's lines, from 1 to 20, each product once."),
});

const listMembersInput = z.object({});
const listMembersOutput = z.object({
  members: z.array(memberSchema).describe(`The people in the user's company, oldest member first, at most ${MEMBERS_MAX}.`),
});

// It adds an order and changes or deletes nothing, so it isn't destructive. Calling
// it twice records two orders, so it isn't idempotent: a client shouldn't repeat it.
const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** A recoverable tool error: the model reads the text and can try again. */
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * Turns a failure into an error the model can act on. A mistake in the request
 * comes back with its explanation. Anything else is ours: the model gets one plain
 * sentence, and the log gets the tool, the company and Postgres's error CODE. Never
 * the message: it can quote a row's values, the SQL or the host (book lesson 19.10).
 */
function toolFailure(tool: string, identity: Identity, error: unknown) {
  if (error instanceof RecoverableError) return toolError(error.message);
  const code = (error as { code?: unknown } | null)?.code;
  console.error(JSON.stringify({ event: "tool_database_error", tool, orgId: identity.orgId, code: typeof code === "string" ? code : "unknown" }));
  // After a lost connection we can't know whether a write was saved, so never
  // tell the model to simply repeat one.
  return toolError(
    tool === "create_order"
      ? "The Stockroom sales database didn't confirm the order. Before trying again, use list_orders to check whether the order was saved."
      : "The Stockroom sales database didn't answer just now. Wait a few seconds and try the same call again.",
  );
}

/** An error when the dates are the wrong way round, or undefined when they are fine. */
function wrongWayRound(from?: string, to?: string) {
  if (!from || !to || from <= to) return undefined;
  return toolError(`The start date ${from} is after the end date ${to}. Swap them, or leave one out, and try again.`);
}

const pkr = (amount: number) => `${amount.toLocaleString("en-US")} PKR`;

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
        "Describes the Stockroom sales database: its five tables (customers, categories, products, orders, order_items), their columns, primary and foreign keys and other rules, and how many rows the user's company has in each. Use this when the user asks how their sales data is organised, what a table or column means, or why the design looks the way it does. It reads the design, not the sales figures: for figures, use get_sales_summary or answer_business_question.",
      inputSchema: describeSchemaInput,
      outputSchema: schemaOutput,
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const result = await forTenant(identity, (tx) => describeSchema(tx, identity.orgId));
        const text = result.tables
          .map((t) => `${t.name} (${t.rowsInYourCompany} rows): ${t.description}\n  columns: ${t.columns.map((c) => c.name).join(", ")}`)
          .join("\n");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("describe_schema", identity, error);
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
      const badDates = wrongWayRound(from, to);
      if (badDates) return badDates;
      try {
        const result = await forTenant(identity, (tx) =>
          answerBusinessQuestion(tx, identity.orgId, question, { from: from ?? null, to: to ?? null, limit }),
        );
        const range = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : "";
        const text = `${result.title}${range}:\n${asLines(result.rows)}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("answer_business_question", identity, error);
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
        const result = await forTenant(identity, (tx) => compareDesigns(tx, identity.orgId, question));
        const text = [
          `Flat spreadsheet: ${result.flat.explanation}\n${asLines(result.flat.rows, 10)}`,
          `Normalized database: ${result.normalized.explanation}\n${asLines(result.normalized.rows, 10)}`,
          `Differences:\n${result.differences.map((d) => `- ${d}`).join("\n")}`,
        ].join("\n\n");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("compare_designs", identity, error);
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the user's company's orders, newest first, one page at a time, with each order's number, date, customer and total. Filter by date range, customer or product. Use this when the user wants to see, find or check individual orders. The answer says how many orders match in all; to continue, call again with nextCursor and the same filters. For totals by month, product or customer, use get_sales_summary instead of adding up pages.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: READ_ONLY,
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      const badDates = wrongWayRound(from, to);
      if (badDates) return badDates;
      try {
        const filters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null, limit, cursor: cursor ?? null };
        const result = await forTenant(identity, (tx) => listOrders(tx, identity.orgId, filters));
        const lines = result.orders.map((o) => `- ${o.orderNo}, ${o.date}, ${o.customer} (${o.city}), ${o.products} product(s), ${pkr(o.totalPkr)}`);
        const more = result.nextCursor ? `More orders follow: call again with cursor "${result.nextCursor}" and the same filters.` : "This is the last page.";
        const text = `${result.matchingOrders} matching order(s), ${pkr(result.matchingTotalPkr)} in all. This page:\n${lines.join("\n") || "(no orders)"}\n${more}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("list_orders", identity, error);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals the user's company's sales by month, product or customer, optionally for a date range, together with the overall number of orders and revenue. Use this for totals, trends and comparisons. For individual orders use list_orders, and for other questions, such as slow-moving products or inactive customers, use answer_business_question. Amounts are in Pakistani rupees (PKR).",
      inputSchema: summaryInput,
      outputSchema: summaryOutput,
      annotations: READ_ONLY,
    },
    async ({ groupBy, from, to, limit }) => {
      const badDates = wrongWayRound(from, to);
      if (badDates) return badDates;
      try {
        const result = await forTenant(identity, (tx) => salesSummary(tx, identity.orgId, groupBy, { from: from ?? null, to: to ?? null, limit }));
        const text = `${result.totalOrders} order(s), ${pkr(result.totalRevenuePkr)} in all. By ${groupBy}:\n${asLines(result.rows, 50)}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("get_sales_summary", identity, error);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Record a new order",
      description:
        "Records a new order for the user's company: one customer and one or more products with quantities. Use this only when the user clearly asks to add or record an order, and confirm the customer, products and quantities with them first if anything is unclear. Prices come from the company's catalog and can't be set here. The customer and products must already exist. Each call records another order, so never repeat a call that succeeded.",
      inputSchema: createOrderInput,
      outputSchema: createOrderOutput,
      annotations: ADDS_DATA,
    },
    async ({ customer, date, items }) => {
      try {
        const result = await forTenant(identity, (tx) => createOrder(tx, identity.orgId, { customer, date: date ?? null, items }));
        const lines = result.items.map((i) => `- ${i.quantity} x ${i.product} at ${pkr(i.unitPricePkr)} = ${pkr(i.lineTotalPkr)}`);
        const text = `Order ${result.orderNo} recorded for ${result.customer} on ${result.date}:\n${lines.join("\n")}\nTotal: ${pkr(result.totalPkr)}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("create_order", identity, error);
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
