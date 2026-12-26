// Copies the demo company's sales data into YOUR company, so the account you
// sign in with sees it. Run it with your company's ID (the organization ID
// from the sign-in database; see NOTES.md for how to find it):
//
//   npm run db:seed -- <your-org-id>            -> the dev branch (.env.step-14-dev)
//   npm run db:seed:step-14 -- <your-org-id>    -> the deployed branch (.env.step-14)
//
// It fills the SHARED database. For a company with its own database, use
// scripts/provision-dedicated.ts instead.
//
// It is safe to run twice: a company that already has customers is skipped.

import pg from "pg";
import { tenantDatabases } from "./databases.ts";

/** The smallest part of pg.Client this script needs (the tests pass the same). */
type SqlClient = Pick<pg.Client, "query">;

export const DEMO_ORG_ID = "org_demo_stockroom";

// Better Auth organization IDs are letters and digits; refuse anything else
// before it gets near a query (it is passed as a parameter anyway).
const ORG_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Sets the company for the rest of this transaction, as forTenant() does in the Worker. */
export async function actAs(client: SqlClient, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

// What to copy, with the columns a company can't share (its own IDs) left out.
// Rows are matched by their natural keys (email, name, order number) instead.
const READ = {
  flat: `SELECT order_no, order_date::text, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
         FROM staging.flat_sales WHERE org_id = $1 ORDER BY row_no`,
  customers: "SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY customer_id",
  categories: "SELECT name FROM categories WHERE org_id = $1 ORDER BY category_id",
  products: `SELECT p.name, g.name AS category, p.list_price::text FROM products p
             JOIN categories g ON g.org_id = p.org_id AND g.category_id = p.category_id WHERE p.org_id = $1 ORDER BY p.product_id`,
  orders: `SELECT o.order_no, o.order_date::text, c.email FROM orders o
           JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id WHERE o.org_id = $1 ORDER BY o.order_no`,
  items: `SELECT o.order_no, p.name AS product, i.quantity, i.unit_price::text FROM order_items i
          JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
          JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE i.org_id = $1`,
};

// $1 is the new company, $2 the rows read above, as one JSON value.
const WRITE: Record<keyof typeof READ, string> = {
  flat: `INSERT INTO staging.flat_sales (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
         SELECT $1, r.* FROM jsonb_to_recordset($2::jsonb) AS r(order_no text, order_date date, customer_name text, customer_email text,
                                                               customer_city text, product_name text, category text, unit_price text, quantity text)`,
  customers: "INSERT INTO customers (org_id, name, email, city) SELECT $1, r.* FROM jsonb_to_recordset($2::jsonb) AS r(name text, email text, city text)",
  categories: "INSERT INTO categories (org_id, name) SELECT $1, r.name FROM jsonb_to_recordset($2::jsonb) AS r(name text)",
  products: `INSERT INTO products (org_id, name, category_id, list_price)
             SELECT $1, r.name, g.category_id, r.list_price FROM jsonb_to_recordset($2::jsonb) AS r(name text, category text, list_price numeric)
             JOIN categories g ON g.org_id = $1 AND g.name = r.category`,
  orders: `INSERT INTO orders (org_id, order_no, order_date, customer_id)
           SELECT $1, r.order_no, r.order_date, c.customer_id FROM jsonb_to_recordset($2::jsonb) AS r(order_no text, order_date date, email text)
           JOIN customers c ON c.org_id = $1 AND c.email = r.email ORDER BY r.order_no`,
  items: `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
          SELECT $1, o.order_id, p.product_id, r.quantity, r.unit_price
          FROM jsonb_to_recordset($2::jsonb) AS r(order_no text, product text, quantity int, unit_price numeric)
          JOIN orders o ON o.org_id = $1 AND o.order_no = r.order_no
          JOIN products p ON p.org_id = $1 AND p.name = r.product`,
};
const TABLES = ["flat", "customers", "categories", "products", "orders", "items"] as const; // parents before children

/**
 * Copies the demo company's rows into orgId. Call it inside a transaction.
 * Returns false if orgId already has data.
 *
 * Row-level security is forced on the tables' owner too, so one query can never
 * see two companies. The copy therefore reads everything as the demo company
 * first, then switches and writes everything as the new one.
 */
export async function seedCompany(client: SqlClient, orgId: string): Promise<boolean> {
  if (!ORG_ID.test(orgId) || orgId === DEMO_ORG_ID) throw new Error(`"${orgId}" is not a company ID this script can seed.`);

  await actAs(client, orgId);
  const existing = await client.query("SELECT 1 FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
  if (existing.rowCount !== 0) return false;

  await writeCompany(client, orgId, await readCompany(client, DEMO_ORG_ID));
  return true;
}

/** One company's rows, table by table, as JSON. */
export type CompanyCopy = Map<string, string>;

/** Reads a company's rows (usually the demo company's), as that company. */
export async function readCompany(client: SqlClient, orgId: string): Promise<CompanyCopy> {
  await actAs(client, orgId);
  const copy: CompanyCopy = new Map();
  for (const table of TABLES) copy.set(table, JSON.stringify((await client.query(READ[table], [orgId])).rows));
  return copy;
}

/** Writes rows read by readCompany into orgId, as orgId. The source may be another database. */
export async function writeCompany(client: SqlClient, orgId: string, copy: CompanyCopy): Promise<void> {
  if (!ORG_ID.test(orgId) || orgId === DEMO_ORG_ID) throw new Error(`"${orgId}" is not a company ID this script can seed.`);
  await actAs(client, orgId);
  for (const table of TABLES) await client.query(WRITE[table], [orgId, copy.get(table)]);
}

if (import.meta.main) {
  const orgId = process.argv[2];
  if (!orgId) {
    console.error("Give your company's ID: npm run db:seed -- <your-org-id>");
    process.exit(1);
  }
  const { url, host } = tenantDatabases()[0]!; // the shared one always comes first
  console.log(`Seeding company ${orgId} on ${host}`);
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    // One transaction: either the whole company is copied, or nothing is.
    await client.query("BEGIN");
    const seeded = await seedCompany(client, orgId);
    await client.query("COMMIT");
    console.log(seeded ? "Done: your company now has the demo sales data." : "Skipped: that company already has sales data.");
  } finally {
    await client.end(); // closing without COMMIT rolls everything back
  }
}
