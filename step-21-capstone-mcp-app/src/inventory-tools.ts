import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import type { Tx } from "./db";
import {
  MOVEMENT_KINDS,
  PAGE_MAX,
  REORDER_FORM_MAX,
  listStock,
  listSuppliers,
  movementResultSchema,
  recordMovement,
  reorderForm,
  reorderFormSchema,
  skuSchema,
  stockPageSchema,
  supplierSchema,
} from "./inventory";
import { overWriteLimit } from "./rate-limit";
import { forTenant } from "./router";
import { NEEDS_WRITE } from "./scopes";
import { getSettings } from "./settings";
import type { TenantContext } from "./tenant";
import { toolFailure } from "./tool-errors";
import { quoted, withDataNotice } from "./untrusted";
import { WIDGETS } from "./widgets";

// The core inventory tools: what is in stock, who supplies it, what changed, and
// what to reorder. Any member of the company may use them; the company is always the
// signed-in user's, from the verified token, never an input.

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Adds one movement to the ledger and changes nothing that was there. Calling it twice
// records two movements, so it is not idempotent: a client shouldn't repeat it.
const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const pkr = (amount: number) => `${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} PKR`;

const listProductsInput = z.strictObject({
  search: z.string().trim().min(1).max(60).optional().describe("Only products whose name or SKU contains this text, for example tea. Leave out for all."),
  lowOnly: z.boolean().default(false).describe("True for only products at or below their reorder point. Defaults to false."),
  supplier: z.string().trim().min(1).max(100).optional().describe("Only products whose preferred supplier has exactly this name, as list_suppliers shows it."),
  limit: z.number().int().min(1).max(PAGE_MAX).default(20).describe(`How many products per page, from 1 to ${PAGE_MAX}. Defaults to 20.`),
  cursor: z.string().min(1).max(40).optional().describe("nextCursor from the previous page, exactly as returned, with the same filters. Leave out for the first page."),
});

const recordMovementInput = z.strictObject({
  sku: skuSchema,
  kind: z
    .enum(MOVEMENT_KINDS)
    .describe(
      "What happened. receive: goods came in without a purchase order (for an order, use receive_purchase_order). sale: sold or used. adjust: damage, loss or a correction. count: the shelf was counted.",
    ),
  quantity: z
    .number()
    .int()
    .min(-100_000)
    .max(100_000)
    .describe("receive and sale: how many units, 1 or more. adjust: the change, such as -3 for three damaged units. count: how many are on the shelf, 0 or more; the quantity on hand is set to it."),
  note: z.string().trim().max(300).default("").describe("Why, in a few words, for example 'two cartons water-damaged'. Optional."),
});

const dashboardSchema = z.object({
  kpis: z.object({
    activeProducts: z.number().int(),
    lowStockProducts: z.number().int().describe("At or below their reorder point."),
    outOfStockProducts: z.number().int(),
    stockValuePkr: z.number().describe("Sum of on hand times today's unit cost."),
    openOrders: z.number().int().describe("Purchase orders waiting for approval, approved or sent."),
    openOrdersValuePkr: z.number(),
    waitingForApproval: z.number().int(),
    overdueOrders: z.number().int(),
  }),
  lowStock: z.array(z.object({ sku: z.string(), name: z.string(), onHand: z.number().int(), onOrder: z.number().int(), reorderPoint: z.number().int(), supplier: z.union([z.string(), z.null()]) })),
  openOrders: z.array(z.object({ poNumber: z.string(), supplier: z.string(), status: z.string(), totalPkr: z.number(), expectedOn: z.union([z.string(), z.null()]), overdue: z.boolean() })),
  approvalThresholdPkr: z.number(),
});
type Dashboard = z.infer<typeof dashboardSchema>;

/** The dashboard's figures in four statements, all in the caller's company. */
export async function dashboard(tx: Tx, orgId: string): Promise<Dashboard> {
  const settings = await getSettings(tx, orgId);
  const all = await listStock(tx, orgId, { search: null, lowOnly: false, supplier: null, limit: 1000, after: null });
  const low = all.products.filter((p) => p.low);
  const orders = await tx.query<{ po_no: number; supplier: string; status: string; total: string; expected_on: string | null; overdue: boolean }>(
    `SELECT o.po_no, s.name AS supplier, o.status, to_char(o.expected_on, 'YYYY-MM-DD') AS expected_on,
            (o.status = 'sent' AND o.expected_on + $2::int < current_date) AS overdue,
            (SELECT COALESCE(sum(l.quantity * l.unit_cost), 0) FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id) AS total
     FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
     WHERE o.org_id = $1 AND o.status IN ('pending_approval', 'approved', 'sent')
     ORDER BY o.po_no`,
    [orgId, settings.deliveryGraceDays],
  );
  const open = orders.rows.map((o) => ({ poNumber: `PO-${o.po_no}`, supplier: o.supplier, status: o.status, totalPkr: Number(o.total), expectedOn: o.expected_on, overdue: o.overdue }));
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    kpis: {
      activeProducts: all.matching,
      lowStockProducts: low.length,
      outOfStockProducts: all.products.filter((p) => p.onHand <= 0).length,
      stockValuePkr: round(all.products.reduce((sum, p) => sum + p.stockValuePkr, 0)),
      openOrders: open.length,
      openOrdersValuePkr: round(open.reduce((sum, o) => sum + o.totalPkr, 0)),
      waitingForApproval: open.filter((o) => o.status === "pending_approval").length,
      overdueOrders: open.filter((o) => o.overdue).length,
    },
    lowStock: low.slice(0, 15).map((p) => ({ sku: p.sku, name: p.name, onHand: p.onHand, onOrder: p.onOrder, reorderPoint: p.reorderPoint, supplier: p.supplier })),
    openOrders: open.slice(0, 15),
    approvalThresholdPkr: settings.approvalThreshold,
  };
}

export function registerInventoryTools(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "list_products",
    {
      title: "List products and stock",
      description:
        "Lists the user's company's products with their SKU, quantity on hand, quantity on order, reorder point, unit cost and preferred supplier, one page at a time, and shows them in an interactive stock table. Filter by text, by supplier, or to low-stock products only. " +
        "Use this when the user asks what is in stock, how many of something they have, or what is running low. The answer says how many products match; to continue, call again with nextCursor and the same filters. For the overall picture (stock value, open orders, overdue deliveries) use show_inventory_dashboard.",
      inputSchema: listProductsInput,
      outputSchema: stockPageSchema,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.stockTable.uri } },
    },
    async ({ search, lowOnly, supplier, limit, cursor }) => {
      try {
        const page = await forTenant(tenant, (tx) => listStock(tx, tenant.orgId, { search: search ?? null, lowOnly, supplier: supplier ?? null, limit, after: cursor ?? null }));
        const lines = page.products.map(
          (p) => `- ${p.sku} ${quoted(p.name)}: ${p.onHand} ${p.unit} on hand${p.onOrder ? `, ${p.onOrder} on order` : ""}, reorder at ${p.reorderPoint}${p.low ? " (LOW)" : ""}`,
        );
        const more = page.nextCursor ? `More follow: call again with cursor "${page.nextCursor}" and the same filters.` : "This is the last page.";
        const text = withDataNotice(`${page.matching} matching product(s), ${page.lowStockMatching} low. This page:\n${lines.join("\n") || "(none)"}\n${more}`);
        return { content: [{ type: "text", text }], structuredContent: page };
      } catch (error) {
        return toolFailure("list_products", tenant, error);
      }
    },
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description:
        "Lists the user's company's suppliers with their contact details, lead time in days, payment terms, notes, and how many of their products are low. Use this when the user asks who supplies what, how to reach a supplier, or before creating a purchase order, to get the supplier's exact name.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({ suppliers: z.array(supplierSchema) }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const suppliers = await forTenant(tenant, (tx) => listSuppliers(tx, tenant.orgId));
        // Names and notes were typed by people in the company: quoted data.
        const lines = suppliers.map(
          (s) => `- ${quoted(s.name)}: lead time ${s.leadTimeDays} day(s), ${quoted(s.paymentTerms || "no terms recorded")}, ${s.products} product(s), ${s.lowStockProducts} low${s.notes ? `. Notes: ${quoted(s.notes)}` : ""}`,
        );
        return { content: [{ type: "text", text: withDataNotice(`${suppliers.length} supplier(s):\n${lines.join("\n") || "(none)"}`) }], structuredContent: { suppliers } };
      } catch (error) {
        return toolFailure("list_suppliers", tenant, error);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Records one change to a product's stock: goods received without a purchase order, a sale, an adjustment (damage, loss, correction) or a shelf count. Returns the quantity on hand before and after, and whether it is now low. " +
        "Use this only when the user clearly says what happened to one product; ask if the product or quantity is unclear. If the user gives a CSV, a spreadsheet or a list of several rows, never apply them one by one with this tool: use import_stock_csv, which asks a manager to confirm and reports every row, bad rows included. For goods that arrived on a purchase order, use receive_purchase_order instead, so the order is closed too. Stock can't go below zero. Each call records another movement, so never repeat a call that succeeded.",
      inputSchema: recordMovementInput,
      outputSchema: movementResultSchema,
      annotations: ADDS_DATA,
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ sku, kind, quantity, note }) => {
      const limited = await overWriteLimit(tenant, "record_stock_movement");
      if (limited) return limited;
      try {
        const result = await forTenant(tenant, (tx) => recordMovement(tx, tenant.orgId, tenant.userId, { sku, kind, quantity, note }));
        const change = result.change === 0 ? "no change (the count matched)" : `${result.change > 0 ? "+" : ""}${result.change}`;
        const lowNote = result.low ? ` It is at or below its reorder point of ${result.reorderPoint}: consider open_reorder_form.` : "";
        const text = `Recorded ${kind} for ${result.sku} (${quoted(result.name)}): ${change}. On hand ${result.onHandBefore} -> ${result.onHandAfter} ${result.unit}.${lowNote}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("record_stock_movement", tenant, error);
      }
    },
  );

  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Opens an interactive reorder form: every low-stock product not already covered by open purchase orders, grouped by preferred supplier, with its suggested reorder quantity. The user changes quantities and presses a button per supplier, which creates a draft purchase order (create_purchase_order). " +
        "Use this when the user asks what to reorder, or wants to restock. It creates nothing by itself. If no form is shown, list the suggestions and create the drafts the user agrees to with create_purchase_order.",
      inputSchema: z.strictObject({}),
      outputSchema: reorderFormSchema,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.reorderForm.uri } },
    },
    async () => {
      try {
        const form = await forTenant(tenant, (tx) => reorderForm(tx, tenant.orgId));
        const lines = form.suppliers.map((s) => `- ${quoted(s.name)} (lead time ${s.leadTimeDays} day(s)): ${s.items.map((i) => `${i.sku} x ${i.suggestedQty} (on hand ${i.onHand})`).join(", ")}`);
        if (form.noSupplier.length) lines.push(`- No preferred supplier, set one first: ${form.noSupplier.join(", ")}`);
        if (form.coveredByOpenOrders.length) lines.push(`- Low but already on open orders: ${form.coveredByOpenOrders.join(", ")}`);
        const head = form.suppliers.length ? `Reorder suggestions (at most ${REORDER_FORM_MAX} products). Nothing is ordered until the user creates a purchase order:` : "Nothing needs reordering right now.";
        return { content: [{ type: "text", text: withDataNotice(`${head}\n${lines.join("\n")}`) }], structuredContent: form };
      } catch (error) {
        return toolFailure("open_reorder_form", tenant, error);
      }
    },
  );

  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      title: "Inventory dashboard",
      description:
        "Shows the user's company's inventory at a glance in an interactive dashboard: active products, low and out-of-stock products, stock value, open purchase orders and their value, orders waiting for a manager, and overdue deliveries, with the low-stock list and open orders. " +
        "Use this for overview questions such as 'how is our stock?' or 'what needs my attention?', and to start a weekly reorder review. For one product or a full list use list_products; for one order use get_purchase_order.",
      inputSchema: z.strictObject({}),
      outputSchema: dashboardSchema,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.dashboard.uri } },
    },
    async () => {
      try {
        const d = await forTenant(tenant, (tx) => dashboard(tx, tenant.orgId));
        const k = d.kpis;
        const text = [
          `${k.activeProducts} active product(s): ${k.lowStockProducts} low, ${k.outOfStockProducts} out of stock. Stock value ${pkr(k.stockValuePkr)}.`,
          `${k.openOrders} open purchase order(s) worth ${pkr(k.openOrdersValuePkr)}: ${k.waitingForApproval} waiting for a manager, ${k.overdueOrders} overdue.`,
          d.lowStock.length ? `Low: ${d.lowStock.map((p) => `${p.sku} (${p.onHand}/${p.reorderPoint})`).join(", ")}.` : "Nothing is low.",
        ].join("\n");
        return { content: [{ type: "text", text }], structuredContent: d };
      } catch (error) {
        return toolFailure("show_inventory_dashboard", tenant, error);
      }
    },
  );
}
