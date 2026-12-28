import { describe, expect, it } from "vitest";
import { asRole } from "./admin";

// The migrations run on the test Postgres before any test (test/global-setup.ts).
// These check that normalizing lost nothing and fixed what it promised to fix.
// They look at several companies at once, so they run as the superuser, whom
// row-level security doesn't stop. The Worker never can.
const DEMO = "org_demo_stockroom";

function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  return asRole("postgres", async (client) => (await client.query(sql, params)).rows[0] as T);
}

describe("normalization (migrations 0001 to 0004)", () => {
  it("keeps every sale: the same revenue in the flat sheet and the 3NF tables", async () => {
    const flat = await one<{ total: string }>(
      "SELECT sum(unit_price * quantity)::numeric(14,2) AS total FROM staging.sales_1nf WHERE org_id = $1",
      [DEMO],
    );
    const normalized = await one<{ total: string }>(
      "SELECT sum(unit_price * quantity)::numeric(14,2) AS total FROM order_items WHERE org_id = $1",
      [DEMO],
    );
    expect(normalized.total).toBe(flat.total);
  });

  it("stores each customer, category and product once", async () => {
    const counts = await one<{ customers: number; categories: number; products: number; orders: number }>(
      `SELECT (SELECT count(*)::int FROM customers  WHERE org_id = $1) AS customers,
              (SELECT count(*)::int FROM categories WHERE org_id = $1) AS categories,
              (SELECT count(*)::int FROM products   WHERE org_id = $1) AS products,
              (SELECT count(*)::int FROM orders     WHERE org_id = $1) AS orders`,
      [DEMO],
    );
    expect(counts).toEqual({ customers: 12, categories: 7, products: 15, orders: 158 });
  });

  it("gives Rehman Traders one city, their latest", async () => {
    const row = await one<{ cities: number; city: string }>(
      "SELECT count(*)::int AS cities, min(city) AS city FROM customers WHERE org_id = $1 AND name = 'Rehman Traders'",
      [DEMO],
    );
    expect(row).toEqual({ cities: 1, city: "Hyderabad" });
  });

  it("keeps the price each line was sold at (the copy on purpose)", async () => {
    const row = await one<{ prices: string[]; list_price: string }>(
      `SELECT array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS prices, min(p.list_price)::text AS list_price
       FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE i.org_id = $1 AND p.name = 'Black Tea 950g'`,
      [DEMO],
    );
    expect(row.prices).toEqual(["1570.00", "1680.00", "1750.00"]);
    expect(row.list_price).toBe("1750.00");
  });

  it("refuses an order that points at another company's customer", async () => {
    await asRole("postgres", async (client) => {
      const { customer_id } = (await client.query("SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1", [DEMO])).rows[0];
      // The foreign key is (org_id, customer_id): company B + company A's customer matches no row.
      await expect(
        client.query("INSERT INTO orders (org_id, order_no, order_date, customer_id) VALUES ('org_other', 'SO-X', '2026-12-01', $1)", [customer_id]),
      ).rejects.toThrow(/foreign key/);
    }, { keep: false });
  });

  it("enforces the constraints: no zero quantity, no second spelling of a category", async () => {
    await expect(asRole("postgres", (client) => client.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Beverages')", [DEMO]))).rejects.toThrow(/unique/i);
    await asRole("postgres", async (client) => {
      const item = (await client.query("SELECT order_id, product_id FROM order_items WHERE org_id = $1 LIMIT 1", [DEMO])).rows[0];
      await expect(
        client.query("UPDATE order_items SET quantity = 0 WHERE org_id = $1 AND order_id = $2 AND product_id = $3", [DEMO, item.order_id, item.product_id]),
      ).rejects.toThrow(/check constraint/);
    }, { keep: false });
  });
});

describe("seed-my-company", () => {
  it("gives the seeded company its own copy, with the same totals as the demo", async () => {
    const { TEST_SEEDED_ORG_ID } = await import("./test-database.ts");
    const totals = await asRole("postgres", async (client) =>
      (
        await client.query<{ org_id: string; revenue: string; customers: number }>(
          `SELECT i.org_id, sum(i.unit_price * i.quantity)::text AS revenue,
                  (SELECT count(*)::int FROM customers c WHERE c.org_id = i.org_id) AS customers
           FROM order_items i WHERE i.org_id = ANY($1) GROUP BY i.org_id ORDER BY i.org_id`,
          [[DEMO, TEST_SEEDED_ORG_ID]],
        )
      ).rows,
    );
    expect(totals).toHaveLength(2);
    expect(totals[0]!.revenue).toBe(totals[1]!.revenue);
    expect(totals[0]!.customers).toBe(12);
    expect(totals[1]!.customers).toBe(12);
  });
});
