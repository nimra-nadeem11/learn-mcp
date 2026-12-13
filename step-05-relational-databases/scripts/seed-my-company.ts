// Copies the demo company's sales data into YOUR company, so the account you
// sign in with sees it. Run it with your company's ID (the organization ID
// from the sign-in database; see NOTES.md for how to find it):
//
//   npm run db:seed -- <your-org-id>            -> the database in .dev.vars (dev branch)
//   npm run db:seed:step-05 -- <your-org-id>    -> the database in .env.step-05 (deployed branch)
//
// It is safe to run twice: a company that already has customers is skipped.

import pg from "pg";

/** The smallest part of pg.Client this script needs (the tests pass the same). */
type SqlClient = Pick<pg.Client, "query">;

export const DEMO_ORG_ID = "org_demo_stockroom";

// Better Auth organization IDs are letters and digits; refuse anything else
// before it gets near a query (it is passed as a parameter anyway).
const ORG_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Copies the demo company's rows into orgId, in one transaction. Returns false if orgId already has data. */
export async function seedCompany(client: SqlClient, orgId: string): Promise<boolean> {
  if (!ORG_ID.test(orgId) || orgId === DEMO_ORG_ID) throw new Error(`"${orgId}" is not a company ID this script can seed.`);

  const existing = await client.query("SELECT 1 FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
  if (existing.rowCount !== 0) return false;

  await client.query("BEGIN");
  try {
    // The flat sheet too, so compare_designs has a "before" picture for this company.
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
       SELECT $2, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
       FROM staging.flat_sales WHERE org_id = $1 ORDER BY row_no`,
      [DEMO_ORG_ID, orgId],
    );
    // New IDs are generated for the copy, so rows are matched by their natural
    // keys (email, name, order number), which are UNIQUE within a company.
    await client.query(
      "INSERT INTO customers (org_id, name, email, city) SELECT $2, name, email, city FROM customers WHERE org_id = $1",
      [DEMO_ORG_ID, orgId],
    );
    await client.query("INSERT INTO categories (org_id, name) SELECT $2, name FROM categories WHERE org_id = $1", [DEMO_ORG_ID, orgId]);
    await client.query(
      `INSERT INTO products (org_id, name, category_id, list_price)
       SELECT $2, p.name, mine.category_id, p.list_price
       FROM products p
       JOIN categories demo ON demo.org_id = p.org_id AND demo.category_id = p.category_id
       JOIN categories mine ON mine.org_id = $2 AND mine.name = demo.name
       WHERE p.org_id = $1`,
      [DEMO_ORG_ID, orgId],
    );
    await client.query(
      `INSERT INTO orders (org_id, order_no, order_date, customer_id)
       SELECT $2, o.order_no, o.order_date, mine.customer_id
       FROM orders o
       JOIN customers demo ON demo.org_id = o.org_id AND demo.customer_id = o.customer_id
       JOIN customers mine ON mine.org_id = $2 AND mine.email = demo.email
       WHERE o.org_id = $1
       ORDER BY o.order_no`,
      [DEMO_ORG_ID, orgId],
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $2, mo.order_id, mp.product_id, i.quantity, i.unit_price
       FROM order_items i
       JOIN orders   o  ON o.org_id = i.org_id AND o.order_id = i.order_id
       JOIN products p  ON p.org_id = i.org_id AND p.product_id = i.product_id
       JOIN orders   mo ON mo.org_id = $2 AND mo.order_no = o.order_no
       JOIN products mp ON mp.org_id = $2 AND mp.name = p.name
       WHERE i.org_id = $1`,
      [DEMO_ORG_ID, orgId],
    );
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

if (import.meta.main) {
  const orgId = process.argv[2];
  const url = process.env.DATABASE_URL;
  if (!orgId) {
    console.error("Give your company's ID: npm run db:seed -- <your-org-id>");
    process.exit(1);
  }
  if (!url || url.includes("replace-me")) {
    console.error("DATABASE_URL is not set. Put your Neon branch's connection string in .dev.vars (or .env.step-05).");
    process.exit(1);
  }
  const { hostname, pathname } = new URL(url);
  console.log(`Seeding company ${orgId} on ${hostname}${pathname}`);
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    const seeded = await seedCompany(client, orgId);
    console.log(seeded ? "Done: your company now has the demo sales data." : "Skipped: that company already has sales data.");
  } finally {
    await client.end();
  }
}
