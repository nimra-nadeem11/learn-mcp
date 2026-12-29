import { beforeAll, describe, expect, it } from "vitest";
import { callTool, connect, rpc, signUp } from "./helpers";
import { seededManager } from "./seed";

// MCP Apps widgets: the tools name their ui:// screens, the server serves those screens
// as self-contained pages, and the tool results carry the fields the widgets draw
// (widgets/shared/types.ts). The widgets themselves run in the host's iframe, so they
// are tested in Claude and ChatGPT (VERIFICATION.md, level 3).

const MIME = "text/html;profile=mcp-app";
const SCREENS: Record<string, string> = {
  list_products: "ui://stockroom/stock-table.html",
  open_reorder_form: "ui://stockroom/reorder-form.html",
  create_purchase_order: "ui://stockroom/po-card.html",
  get_purchase_order: "ui://stockroom/po-card.html",
  show_inventory_dashboard: "ui://stockroom/dashboard.html",
};
/** Each page once (two tools share the purchase order card). */
const PAGES = [...new Set(Object.values(SCREENS))];

// resources/read names its resource in the Mcp-Name header, as tools/call names its tool.
const readPage = (who: string, uri: string) => rpc(who, "resources/read", { uri }, uri);

let token = "";
let emptyToken = "";

beforeAll(async () => {
  token = (await seededManager("Widget Viewer")).token;
  // A company with no data at all: its screens must come back empty, not with someone else's rows.
  emptyToken = await connect(await signUp("Empty Widget Co"));
});

describe("tools name their screens", () => {
  it("links the stock, reorder, purchase order and dashboard tools to their ui:// pages, and no other tool", async () => {
    const { result } = await rpc(token, "tools/list", {});
    const linked = Object.fromEntries(
      (result.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[]).filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]),
    );
    expect(linked).toEqual(SCREENS);
  });

  it("says in each linked tool's description what the user will see", async () => {
    const { result } = await rpc(token, "tools/list", {});
    const describe = (name: string) => (result.tools as { name: string; description: string }[]).find((t) => t.name === name)!.description;
    expect(describe("list_products")).toMatch(/table/i);
    expect(describe("open_reorder_form")).toMatch(/form/i);
    expect(describe("get_purchase_order")).toMatch(/card/i);
    expect(describe("show_inventory_dashboard")).toMatch(/dashboard/i);
  });
});

describe("the ui:// pages", () => {
  it("are listed as MCP Apps resources", async () => {
    const { result } = await rpc(token, "resources/list", {});
    const pages = (result.resources as { uri: string; mimeType?: string }[]).filter((r) => r.uri.startsWith("ui://"));
    expect(pages.map((p) => p.uri).sort()).toEqual([...PAGES].sort());
    for (const page of pages) expect(page.mimeType, page.uri).toBe(MIME);
  });

  it.each(PAGES)("%s is one self-contained page that loads nothing from elsewhere", async (uri) => {
    const { result } = await readPage(token, uri);
    const [page] = result.contents as { uri: string; mimeType: string; text: string }[];
    expect(page.mimeType).toBe(MIME);
    expect(page.text).toMatch(/^<!doctype html>/i);
    expect(page.text).toContain("<script");
    // The host's sandbox blocks anything fetched from another origin, so a page
    // that tries would render blank in Claude and ChatGPT.
    expect(page.text).not.toMatch(/<script[^>]+src=/i);
    expect(page.text).not.toMatch(/<link[^>]+href=/i);
    expect(page.text.length).toBeLessThan(600_000);
  });

  it("are the same page for every company: they hold no data", async () => {
    for (const uri of PAGES) {
      const mine = (await readPage(token, uri)).result.contents[0].text;
      const theirs = (await readPage(emptyToken, uri)).result.contents[0].text;
      expect(theirs, uri).toBe(mine);
    }
  });
});

describe("tool results carry what the widgets draw", () => {
  it("list_products: the StockTable fields", async () => {
    const { result } = await callTool(token, "list_products", { limit: 3 });
    expect(Object.keys(result.structuredContent).sort()).toEqual(["lowStockMatching", "matching", "nextCursor", "products"]);
    expect(Object.keys(result.structuredContent.products[0]).sort()).toEqual(
      ["low", "name", "onHand", "onOrder", "reorderPoint", "reorderQty", "sku", "stockValuePkr", "supplier", "unit", "unitCostPkr"].sort(),
    );
  });

  it("open_reorder_form: suppliers with items, and the low products it can't group; records nothing", async () => {
    const before = (await callTool(token, "list_purchase_orders", {})).result.structuredContent.matching;
    const { result } = await callTool(token, "open_reorder_form", {});
    expect(Object.keys(result.structuredContent).sort()).toEqual(["coveredByOpenOrders", "noSupplier", "suppliers"]);
    expect(Object.keys(result.structuredContent.suppliers[0]).sort()).toEqual(["items", "leadTimeDays", "name"]);
    expect(Object.keys(result.structuredContent.suppliers[0].items[0]).sort()).toEqual(["name", "onHand", "onOrder", "reorderPoint", "sku", "suggestedQty", "unit", "unitCostPkr"]);
    expect((await callTool(token, "list_purchase_orders", {})).result.structuredContent.matching).toBe(before);
  });

  it("create_purchase_order, the call the form's button makes through the host: the PoCard fields", async () => {
    const { result } = await callTool(token, "create_purchase_order", { supplier: "Karachi Tea Traders", lines: [{ sku: "TEA-950", quantity: 2 }] });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(Object.keys(result.structuredContent).sort()).toEqual(
      ["approvalThresholdPkr", "closedReason", "createdAt", "expectedOn", "lines", "needsManager", "nextStep", "note", "overdue", "poNumber", "status", "supplier", "timeline", "totalPkr"].sort(),
    );
  });

  it("show_inventory_dashboard: KPIs, low stock and open orders", async () => {
    const { result } = await callTool(token, "show_inventory_dashboard", {});
    expect(Object.keys(result.structuredContent).sort()).toEqual(["approvalThresholdPkr", "kpis", "lowStock", "openOrders"]);
  });

  it("gives a company with no data empty screens, never another company's", async () => {
    expect((await callTool(emptyToken, "list_products", {})).result.structuredContent).toEqual({ products: [], matching: 0, lowStockMatching: 0, nextCursor: null });
    expect((await callTool(emptyToken, "open_reorder_form", {})).result.structuredContent).toEqual({ suppliers: [], noSupplier: [], coveredByOpenOrders: [] });
    const d = (await callTool(emptyToken, "show_inventory_dashboard", {})).result.structuredContent;
    expect(d.lowStock).toEqual([]);
    expect(d.openOrders).toEqual([]);
  });
});
