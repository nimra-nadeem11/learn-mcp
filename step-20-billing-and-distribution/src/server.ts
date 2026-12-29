import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { confirmationCodec } from "./confirm";
import { auditEveryTool } from "./audit";
import { meterEveryTool } from "./billing-meter";
import { registerBillingTools } from "./billing-tools";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { registerCompanyTools } from "./company-tools";
import { registerDashboardTools } from "./dashboard-tools";
import { registerDraftTools } from "./draft-tools";
import { registerImportTools } from "./import-tools";
import { registerReportTools } from "./report-tools";
import { registerSearchTools } from "./search-tools";
import {
  FORM_LIST_MAX,
  PAGE_MAX,
  createOrder,
  createOrderOutput,
  listOrders,
  listOrdersOutput,
  orderFormOptions,
  orderFormOutput,
} from "./orders";
import { WIDGETS, registerWidgets } from "./widgets";
import { registerSkills } from "./skills";
import { registerTasks } from "./tasks";
import { registerEventTools, registerEvents } from "./event-tools";
import {
  COMPARISONS,
  GROUPINGS,
  ASKABLE_QUESTIONS,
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
import { forTenant } from "./router";
import { publishAfterCommit } from "./events";
import type { TenantContext } from "./tenant";
import { toolError, toolFailure } from "./tool-errors";
import { quoted, withDataNotice } from "./untrusted";
import { NEEDS_WRITE } from "./scopes";
import { overWriteLimit } from "./rate-limit";

// One schema per input and output: Zod gives the TypeScript type, the runtime
// check and the JSON Schema the client shows the model. Inputs are strictObject: a
// model that sends something not listed, such as a price or a company, gets an
// error instead of believing it was used.

const isoDate = z.iso.date();

const describeSchemaInput = z.strictObject({});

const answerInput = z.strictObject({
  question: z
    .enum(ASKABLE_QUESTIONS)
    .describe(
      [
        "Which question to answer:",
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

const compareInput = z.strictObject({
  question: z
    .enum(COMPARISONS)
    .describe(
      "Which comparison to run: customer_cities (customers whose city differs between rows of the old sheet), product_categories (products filed under two category names) or revenue_by_category (totals the old sheet gets wrong because some cells hold several products).",
    ),
});

const listOrdersInput = z.strictObject({
  from: isoDate.optional().describe("Only orders on or after this day, YYYY-MM-DD. Leave out for no start."),
  to: isoDate.optional().describe("Only orders on or before this day, YYYY-MM-DD. Leave out for no end."),
  customer: z.string().trim().min(1).max(100).optional().describe("Only orders from customers whose name contains this text, for example Green Valley."),
  product: z.string().trim().min(1).max(100).optional().describe("Only orders that include a product whose name contains this text, for example Black Tea."),
  limit: z.number().int().min(1).max(PAGE_MAX).default(10).describe(`How many orders per page, from 1 to ${PAGE_MAX}. Defaults to 10.`),
  cursor: z.string().min(1).max(100).optional().describe("nextCursor from the previous page, exactly as returned, with the same filters. Leave out for the first page."),
});

const summaryInput = z.strictObject({
  groupBy: z.enum(GROUPINGS).describe("What to total by: month (oldest first), product or customer (highest revenue first)."),
  from: isoDate.optional().describe("First day to include, YYYY-MM-DD. Leave out for all history."),
  to: isoDate.optional().describe("Last day to include, YYYY-MM-DD. Leave out for all history."),
  limit: z.number().int().min(1).max(50).default(12).describe("How many products or customers to return, from 1 to 50. Defaults to 12. At least 36 months are returned whatever the limit."),
});

// The form takes nothing: the company is the signed-in user's, never an input.
const orderFormInput = z.strictObject({});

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

// It adds an order and changes or deletes nothing, so it isn't destructive. Calling
// it twice records two orders, so it isn't idempotent: a client shouldn't repeat it.
const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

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
 * `tenant` is the verified caller: company, user and current role, worked out once
 * per request by src/tenant.ts. Every tool scopes its data to
 * tenant.orgId, and no tool takes a user or company ID as input.
 */
export function createServer(tenant: TenantContext): McpServer {
  // Step 16: the seal for confirmations (src/confirm.ts). The SDK runs verify on every
  // retry that echoes a requestState, BEFORE the tool: a state that was changed, has
  // expired, or was made for another company or user is refused with -32602.
  const codec = confirmationCodec(tenant, env.REQUEST_STATE_SECRET);
  const server = new McpServer({ name: "learn-mcp-step-20", version: "0.20.0" }, { requestState: { verify: codec.verify } });
  const confirm = { codec, mcp: server };
  // Step 16: an audit line for every tool registered below (src/audit.ts).
  auditEveryTool(server, tenant);
  // Step 20: the plan check on every tool registered below (src/billing-meter.ts). Called
  // after auditEveryTool, so each call is checked first and a refused call is still audited.
  meterEveryTool(server, tenant, confirm);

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
        const result = await forTenant(tenant, (tx) => describeSchema(tx, tenant.orgId));
        const text = result.tables
          .map((t) => `${t.name} (${t.rowsInYourCompany} rows): ${t.description}\n  columns: ${t.columns.map((c) => c.name).join(", ")}`)
          .join("\n");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("describe_schema", tenant, error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of seven fixed questions about the user's company's sales, such as revenue by city, slow-moving products or inactive customers, optionally for a date range, as a table of rows. For sales totals by month, product or customer, or any chart, use get_sales_summary instead. Pick the closest question from the list; if none fits, tell the user which questions you can answer. For how a quarter, month or year went overall, or a comparison with the period before, use show_dashboard instead of several calls here. Amounts are in Pakistani rupees (PKR).",
      inputSchema: answerInput,
      outputSchema: answerOutput,
      annotations: READ_ONLY,
    },
    async ({ question, from, to, limit }) => {
      const badDates = wrongWayRound(from, to);
      if (badDates) return badDates;
      try {
        const result = await forTenant(tenant, (tx) =>
          answerBusinessQuestion(tx, tenant.orgId, question, { from: from ?? null, to: to ?? null, limit }),
        );
        const range = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : "";
        const text = `${result.title}${range}:\n${asLines(result.rows)}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("answer_business_question", tenant, error);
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
        const result = await forTenant(tenant, (tx) => compareDesigns(tx, tenant.orgId, question));
        const text = [
          `Flat spreadsheet: ${result.flat.explanation}\n${asLines(result.flat.rows, 10)}`,
          `Normalized database: ${result.normalized.explanation}\n${asLines(result.normalized.rows, 10)}`,
          `Differences:\n${result.differences.map((d) => `- ${d}`).join("\n")}`,
        ].join("\n\n");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("compare_designs", tenant, error);
      }
    },
  );

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the user's company's orders, newest first, one page at a time, with each order's number, date, customer and total, and shows them in an interactive orders table with a Next page button. Filter by date range, customer or product. Use this when the user wants to see, find or check individual orders. The answer says how many orders match in all; to continue, call again with nextCursor and the same filters. For totals by month, product or customer, use get_sales_summary instead of adding up pages.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      const badDates = wrongWayRound(from, to);
      if (badDates) return badDates;
      try {
        const filters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null, limit, cursor: cursor ?? null };
        const result = await forTenant(tenant, (tx) => listOrders(tx, tenant.orgId, filters));
        const lines = result.orders.map((o) => `- ${o.orderNo}, ${o.date}, ${quoted(o.customer)} (${quoted(o.city)}), ${o.products} product(s), ${pkr(o.totalPkr)}`);
        const more = result.nextCursor ? `More orders follow: call again with cursor "${result.nextCursor}" and the same filters.` : "This is the last page.";
        const text = withDataNotice(`${result.matchingOrders} matching order(s), ${pkr(result.matchingTotalPkr)} in all. This page:\n${lines.join("\n") || "(no orders)"}\n${more}`);
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("list_orders", tenant, error);
      }
    },
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales summary chart by month, product or customer",
      description:
        "Shows a bar chart of the user's company's sales totals by month, product or customer (top-selling products, best customers, monthly revenue), optionally for a date range, together with the overall number of orders and revenue. Use this for one chart over a date range. For how a quarter, month or year went (KPIs with the change from the period before, several views at once, a forecast), use show_dashboard. For individual orders use list_orders, and for other questions, such as slow-moving products or inactive customers, use answer_business_question. Amounts are in Pakistani rupees (PKR).",
      inputSchema: summaryInput,
      outputSchema: summaryOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
    },
    async ({ groupBy, from, to, limit }) => {
      const badDates = wrongWayRound(from, to);
      if (badDates) return badDates;
      try {
        const result = await forTenant(tenant, (tx) => salesSummary(tx, tenant.orgId, groupBy, { from: from ?? null, to: to ?? null, limit }));
        const text = `${result.totalOrders} order(s), ${pkr(result.totalRevenuePkr)} in all. By ${groupBy}:\n${asLines(result.rows, 50)}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("get_sales_summary", tenant, error);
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
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ customer, date, items }) => {
      const limited = await overWriteLimit(tenant, "create_order");
      if (limited) return limited;
      try {
        const { alreadyRecorded: _, eventIds, ...result } = await forTenant(tenant, (tx) => createOrder(tx, tenant.orgId, { customer, date: date ?? null, items, cause: tenant }));
        // Step 15: the order and its events are committed. One small queue message,
        // and the answer goes back; delivery to subscribers happens in the consumer.
        if (eventIds.length > 0) await publishAfterCommit(tenant);
        const lines = result.items.map((i) => `- ${i.quantity} x ${i.product} at ${pkr(i.unitPricePkr)} = ${pkr(i.lineTotalPkr)}`);
        const text = `Order ${result.orderNo} recorded for ${result.customer} on ${result.date}:\n${lines.join("\n")}\nTotal: ${pkr(result.totalPkr)}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("create_order", tenant, error);
      }
    },
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Opens an interactive order form where the user picks a customer and products from their company's own lists, enters quantities and submits the order themselves. Use this when the user wants to enter or add an order but hasn't given every detail, or asks for a form. It records nothing by itself: the order is saved only when the user presses Submit in the form, which calls create_order. If the user has already given the customer, products and quantities, call create_order directly instead.",
      inputSchema: orderFormInput,
      outputSchema: orderFormOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
    },
    async () => {
      try {
        const result = await forTenant(tenant, (tx) => orderFormOptions(tx, tenant.orgId));
        const more = result.truncated ? ` Only the first ${FORM_LIST_MAX} of each are listed.` : "";
        const text = `The order form is open, with ${result.customers.length} customer(s) and ${result.products.length} product(s) to choose from.${more} Nothing is recorded until the user submits the form. If no form is shown, ask the user for the customer, products and quantities, then call create_order.`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("open_order_form", tenant, error);
      }
    },
  );

  registerWidgets(server);
  // Step 19: the intent-driven dashboard (DESIGN.md).
  registerDashboardTools(server, tenant);
  registerSkills(server, tenant);
  registerCompanyTools(server, tenant, confirm);
  registerSearchTools(server, tenant, confirm);
  registerDraftTools(server, tenant, confirm);
  registerImportTools(server, tenant);
  registerReportTools(server, tenant, confirm);
  // Step 14: the Tasks extension, in front of the report Workflow.
  registerTasks(server, tenant);
  // Step 15: the Events extension (poll and webhook), and its fallback tool.
  registerEvents(server, tenant);
  registerEventTools(server, tenant);
  // Step 20: the plan and usage, and upgrading outside the chat (BILLING.md).
  registerBillingTools(server, tenant, confirm);

  return server;
}
