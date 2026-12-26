import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { asRole } from "./admin";
import { addMember, callTool, connect, signUp } from "./helpers";

// list_orders, get_sales_summary and create_order, called as Claude calls them.
// Each describe that writes uses its own company, so the counts stay exact.

type Page = { matchingOrders: number; matchingTotalPkr: number; orders: { orderNo: string; date: string; customer: string; totalPkr: number }[]; nextCursor: string | null };

async function seededCompany(name: string) {
  const user = await signUp(name);
  await asRole("stockroom_owner", (client) => seedCompany(client, user.personalOrgId));
  return { user, token: await connect(user) };
}

let token = "";
const page = async (args: Record<string, unknown>): Promise<Page> => {
  const reply = await callTool(token, "list_orders", args);
  expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
  return reply.result.structuredContent;
};

beforeAll(async () => {
  ({ token } = await seededCompany("Orders Reader"));
});

describe("list_orders", () => {
  it("pages through every order once, newest first", async () => {
    const seen: string[] = [];
    const dates: string[] = [];
    let total = 0;
    let cursor: string | undefined;
    do {
      const p = await page({ limit: 50, ...(cursor ? { cursor } : {}) });
      expect(p.matchingOrders).toBe(158);
      expect(p.matchingTotalPkr).toBe(5_533_930);
      seen.push(...p.orders.map((o) => o.orderNo));
      dates.push(...p.orders.map((o) => o.date));
      total += p.orders.reduce((sum, o) => sum + o.totalPkr, 0);
      cursor = p.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(158);
    expect(new Set(seen).size).toBe(158);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(total).toBe(5_533_930);
  });

  it("returns 10 orders when no limit is given, and at most 50", async () => {
    expect((await page({})).orders).toHaveLength(10);
    const tooMany = await callTool(token, "list_orders", { limit: 500 });
    expect(tooMany.error ?? tooMany.result?.isError).toBeTruthy();
  });

  it("filters by customer, product and date range together", async () => {
    const p = await page({ customer: "rehman", product: "black tea", from: "2026-01-01", to: "2026-12-31", limit: 50 });
    expect(p.orders.length).toBeGreaterThan(0);
    expect(p.matchingOrders).toBe(p.orders.length);
    expect(new Set(p.orders.map((o) => o.customer))).toEqual(new Set(["Rehman Traders"]));
    expect((await page({ customer: "rehman", limit: 50 })).matchingOrders).toBe(17);
    expect((await page({ customer: "%" })).matchingOrders).toBe(0); // plain text, not a wildcard
  });

  it("gives recoverable errors for a broken cursor and for dates the wrong way round", async () => {
    for (const cursor of ["not-a-cursor", btoa("2026-13-45|1"), btoa("2026-01-01|1; DROP TABLE orders")]) {
      const reply = await callTool(token, "list_orders", { cursor });
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0].text).toMatch(/cursor isn't valid/);
    }
    const dates = await callTool(token, "list_orders", { from: "2026-12-01", to: "2026-01-01" });
    expect(dates.result.content[0].text).toMatch(/after the end date/);
  });
});

describe("get_sales_summary", () => {
  it.each(["month", "product", "customer"])("totals by %s add up to the overall total", async (groupBy) => {
    const { structuredContent } = (await callTool(token, "get_sales_summary", { groupBy, limit: 50 })).result;
    expect(structuredContent).toMatchObject({ totalOrders: 158, totalRevenuePkr: 5_533_930 });
    const sum = structuredContent.rows.reduce((n: number, r: { revenue_pkr: number }) => n + r.revenue_pkr, 0);
    expect(sum).toBeCloseTo(5_533_930, 2);
  });

  it("keeps the overall total when only the top few are listed", async () => {
    const { structuredContent } = (await callTool(token, "get_sales_summary", { groupBy: "customer", limit: 2 })).result;
    expect(structuredContent.rows).toHaveLength(2);
    expect(structuredContent.totalRevenuePkr).toBe(5_533_930);
  });
});

describe("create_order", () => {
  it("records the order with the catalog's price, numbers it and lists it", async () => {
    const { token: writer } = await seededCompany("Orders Writer");
    const reply = await callTool(writer, "create_order", {
      customer: "rehman traders",
      date: "2026-12-10",
      items: [{ product: "Black Tea 950g", quantity: 4 }, { product: "Mango Juice 1L", quantity: 10 }],
    });
    expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
    const order = reply.result.structuredContent;
    expect(order).toMatchObject({ orderNo: "SO-1159", date: "2026-12-10", customer: "Rehman Traders" });
    expect(order.items[0]).toEqual({ product: "Black Tea 950g", quantity: 4, unitPricePkr: 1750, lineTotalPkr: 7000 });
    expect(order.totalPkr).toBe(order.items[0].lineTotalPkr + order.items[1].lineTotalPkr);

    const { result } = await callTool(writer, "list_orders", { customer: "Rehman", from: "2026-12-10", to: "2026-12-10" });
    expect(result.structuredContent.orders).toEqual([expect.objectContaining({ orderNo: "SO-1159", products: 2, totalPkr: order.totalPkr })]);
  });

  it("uses today in Pakistan when no date is given", async () => {
    const { token: writer } = await seededCompany("Orders Today");
    const reply = await callTool(writer, "create_order", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 1 }] });
    expect(reply.result.structuredContent.date).toBe(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(new Date()));
  });

  it("gives five orders at the same moment five different numbers", async () => {
    const { token: writer } = await seededCompany("Orders Busy");
    const replies = await Promise.all(
      Array.from({ length: 5 }, () => callTool(writer, "create_order", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 1 }] })),
    );
    const numbers = replies.map((r) => r.result.structuredContent.orderNo).sort();
    expect(numbers).toEqual(["SO-1159", "SO-1160", "SO-1161", "SO-1162", "SO-1163"]);
  });

  it("refuses bad input and records nothing", async () => {
    const { user, token: writer } = await seededCompany("Orders Refused");
    const tea = { product: "Black Tea 950g", quantity: 1 };
    const refused: [string, Record<string, unknown>, RegExp?][] = [
      ["unknown customer", { customer: "Nobody", items: [tea] }, /No customer called "Nobody".*Rehman Traders/],
      ["unknown product", { customer: "Rehman Traders", items: [tea, { product: "Black Teapot", quantity: 1 }] }, /No product called "Black Teapot".*Black Tea 950g/],
      ["the same product twice", { customer: "Rehman Traders", items: [tea, { product: "black tea 950G", quantity: 2 }] }, /on the order twice/],
      ["a future date", { customer: "Rehman Traders", date: "2999-01-01", items: [tea] }, /in the future/],
      ["no items", { customer: "Rehman Traders", items: [] }],
      ["zero quantity", { customer: "Rehman Traders", items: [{ ...tea, quantity: 0 }] }],
      ["half a unit", { customer: "Rehman Traders", items: [{ ...tea, quantity: 1.5 }] }],
      ["a price from the model", { customer: "Rehman Traders", items: [{ ...tea, unit_price: 1 }] }],
      ["a company from the model", { customer: "Rehman Traders", org_id: "org_demo_stockroom", items: [tea] }],
    ];
    for (const [name, args, message] of refused) {
      const reply = await callTool(writer, "create_order", args);
      expect(reply.error ?? reply.result?.isError, name).toBeTruthy();
      if (message) expect(reply.result.content[0].text, name).toMatch(message);
    }
    expect((await callTool(writer, "list_orders", {})).result.structuredContent.matchingOrders).toBe(158);
    expect(user.personalOrgId).not.toBe("org_demo_stockroom");
  });

  it("records the order in the company of the token, for a user of two companies", async () => {
    const { user: boss, token: bossToken } = await seededCompany("Orders Boss");
    const helper = await signUp("Orders Helper");
    await addMember(helper, boss.personalOrgId, "member");
    const inBoss = await connect(helper, boss.personalOrgId);
    const inOwn = await connect(helper, helper.personalOrgId);
    const args = { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 1 }] };
    expect((await callTool(inBoss, "create_order", args)).result.structuredContent.orderNo).toBe("SO-1159");
    expect((await callTool(inOwn, "create_order", args)).result.content[0].text).toMatch(/has no customers yet/);
    expect((await callTool(bossToken, "list_orders", {})).result.structuredContent.matchingOrders).toBe(159);
  });
});
