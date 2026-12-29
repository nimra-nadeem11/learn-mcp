import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { asRole } from "./admin";
import { callTool, connect, rpc, signUp } from "./helpers";

// MCP Apps widgets (step 9): the tools name their ui:// screens, the server serves
// those screens as self-contained pages, and the tool results carry the fields the
// widgets draw (widgets/shared/types.ts). The widgets themselves run in the host's
// iframe, so they are tested by hand in Claude and ChatGPT (see NOTES.md).

const MIME = "text/html;profile=mcp-app";
const SCREENS: Record<string, string> = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  // Step 14: a report's progress and then the report, for the task tool and its fallback.
  generate_sales_report: "ui://stockroom/task-status.html",
  get_report_status: "ui://stockroom/task-status.html",
  // Step 19: several approved panels for one period.
  show_dashboard: "ui://stockroom/dashboard.html",
  // Step 20: the company's plan and usage this month.
  get_my_plan: "ui://stockroom/my-plan.html",
};
/** Each page once (two tools share the report page). */
const PAGES = [...new Set(Object.values(SCREENS))];

// resources/read names its resource in the Mcp-Name header, as tools/call names its tool.
const readPage = (who: string, uri: string) => rpc(who, "resources/read", { uri }, uri);

let token = "";
let emptyToken = "";

beforeAll(async () => {
  const seeded = await signUp("Widget Viewer");
  await asRole("stockroom_owner", (client) => seedCompany(client, seeded.personalOrgId));
  token = await connect(seeded);
  // A company with no data at all: its form must come back empty, not with someone else's lists.
  emptyToken = await connect(await signUp("Empty Widget Co"));
});

describe("tools name their screens", () => {
  it("links list_orders, get_sales_summary, open_order_form, the report tools and show_dashboard to their ui:// pages, and no other tool", async () => {
    const { result } = await rpc(token, "tools/list", {});
    const linked = Object.fromEntries(
      (result.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[])
        .filter((t) => t._meta?.ui?.resourceUri)
        .map((t) => [t.name, t._meta!.ui!.resourceUri]),
    );
    expect(linked).toEqual(SCREENS);
  });

  it("says in each linked tool's description what the user will see", async () => {
    const { result } = await rpc(token, "tools/list", {});
    const describe = (name: string) => (result.tools as { name: string; description: string }[]).find((t) => t.name === name)!.description;
    expect(describe("list_orders")).toMatch(/table/i);
    expect(describe("get_sales_summary")).toMatch(/chart/i);
    expect(describe("open_order_form")).toMatch(/form/i);
    expect(describe("show_dashboard")).toMatch(/dashboard/i);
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
    for (const uri of Object.values(SCREENS)) {
      const mine = (await readPage(token, uri)).result.contents[0].text;
      const theirs = (await readPage(emptyToken, uri)).result.contents[0].text;
      expect(theirs, uri).toBe(mine);
    }
  });
});

describe("tool results carry what the widgets draw", () => {
  it("list_orders: the OrdersTable fields", async () => {
    const { result } = await callTool(token, "list_orders", { limit: 3 });
    expect(Object.keys(result.structuredContent).sort()).toEqual(["matchingOrders", "matchingTotalPkr", "nextCursor", "orders"]);
    expect(Object.keys(result.structuredContent.orders[0]).sort()).toEqual(["city", "customer", "date", "orderNo", "products", "totalPkr"]);
  });

  it.each(["month", "product", "customer"])("get_sales_summary by %s: a label and revenue_pkr in every row", async (groupBy) => {
    const { result } = await callTool(token, "get_sales_summary", { groupBy });
    expect(result.structuredContent.groupBy).toBe(groupBy);
    for (const row of result.structuredContent.rows) {
      expect(typeof row[groupBy]).toBe("string");
      expect(typeof row.revenue_pkr).toBe("number");
    }
  });
});

describe("open_order_form", () => {
  it("lists the company's own customers and products, with prices, and records nothing", async () => {
    const before = (await callTool(token, "list_orders", {})).result.structuredContent.matchingOrders;
    const { result } = await callTool(token, "open_order_form", {});
    expect(result.isError).toBeFalsy();
    const form = result.structuredContent;
    expect(form.customers.map((c: { name: string }) => c.name)).toContain("Rehman Traders");
    expect(form.products).toContainEqual({ name: "Black Tea 950g", listPricePkr: expect.any(Number) });
    expect(form.truncated).toBe(false);
    expect(result.content[0].text).toMatch(/Nothing is recorded until the user submits/);
    expect((await callTool(token, "list_orders", {})).result.structuredContent.matchingOrders).toBe(before);
  });

  it("gives a company with no data empty lists, never another company's", async () => {
    const { result } = await callTool(emptyToken, "open_order_form", {});
    expect(result.structuredContent).toEqual({ customers: [], products: [], truncated: false });
  });

  it("takes no input: a company or user ID can't be passed in", async () => {
    const reply = await callTool(token, "open_order_form", { orgId: "someone-else" });
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
  });

  it("submitting the form is create_order, the same call the widget makes through the host", async () => {
    const { result } = await callTool(token, "create_order", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 2 }] });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(Object.keys(result.structuredContent).sort()).toEqual(["customer", "date", "items", "orderNo", "totalPkr"]);
  });
});
