// Gives one company its own database: the operator's job, never a tool's.
//
//   npm run db:provision-dedicated -- <org-id>            -> the dev databases
//   npm run db:provision-dedicated:step-10 -- <org-id>    -> the deployed databases
//
// Before it: the database exists, DATABASE_URL_DEDICATED_1 is in the env file, and
// `npm run db:migrate` has run. It copies the demo sales into the company's
// database, removes the demo company from there (the migrations brought it), and
// LAST points the router at it. If anything fails earlier, the company isn't moved.

import pg from "pg";
import { tenantDatabases } from "./databases.ts";
import { DEMO_ORG_ID, actAs, readCompany, seedCompany, writeCompany, type CompanyCopy } from "./seed-my-company.ts";

type SqlClient = Pick<pg.Client, "query">;

// Children before parents, so no foreign key is in the way.
const COMPANY_TABLES = [
  "order_items", "orders", "products", "categories", "customers",
  "staging.flat_sales", "staging.sales_1nf", "staging.order_lines_2nf", "staging.orders_2nf", "staging.products_2nf",
];

/**
 * Fills the dedicated database for one company. Call it inside a transaction on that database.
 * The demo rows come from the dedicated database itself on its first company. After that
 * they are gone from there (this function removes them), so pass the demo company read
 * from the shared database instead: a reused dedicated database (one copied from the step
 * before) has no demo company left.
 */
export async function fillDedicated(dedicated: SqlClient, orgId: string, demo?: CompanyCopy): Promise<void> {
  if (demo) {
    await actAs(dedicated, orgId);
    const { rowCount } = await dedicated.query("SELECT 1 FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
    if (rowCount === 0) await writeCompany(dedicated, orgId, demo);
  } else {
    await seedCompany(dedicated, orgId);
  }
  await actAs(dedicated, DEMO_ORG_ID);
  for (const table of COMPANY_TABLES) await dedicated.query(`DELETE FROM ${table} WHERE org_id = $1`, [DEMO_ORG_ID]);

  await actAs(dedicated, orgId);
  const { rows } = await dedicated.query("SELECT count(*)::int AS own, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM customers", [orgId]);
  if (rows[0].own === 0) throw new Error("The dedicated database has no sales data for this company, so nothing was changed.");
  if (rows[0].others !== 0) throw new Error("The dedicated database already holds another company, so nothing was changed.");
}

/** Points the router at the dedicated database. Call it inside a transaction on the SHARED database. */
export async function routeToDedicated(shared: SqlClient, orgId: string, binding: string): Promise<void> {
  await actAs(shared, orgId);
  const { rowCount } = await shared.query("SELECT 1 FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
  // Moving the route would leave those rows behind, where the company can't see them.
  if (rowCount !== 0) throw new Error("This company already has sales data in the shared database. Move that data first.");
  await shared.query(
    `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', $2)
     ON CONFLICT (org_id) DO UPDATE SET tier = excluded.tier, database_binding = excluded.database_binding, updated_at = now()`,
    [orgId, binding],
  );
}

async function inTransaction(url: string, work: (client: SqlClient) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    await work(client);
    await client.query("COMMIT");
  } finally {
    await client.end(); // closing without COMMIT rolls everything back
  }
}

if (import.meta.main) {
  const orgId = process.argv[2];
  const [shared, ...dedicated] = tenantDatabases();
  const target = dedicated.find((d) => d.name === (process.argv[3] ?? "dedicated-1"));
  if (!orgId || !target) {
    console.error("Give the company's ID, and put DATABASE_URL_DEDICATED_1 in the env file: npm run db:provision-dedicated -- <org-id>");
    process.exit(1);
  }
  console.log(`Company ${orgId} gets ${target.name} (${target.host})`);
  let demo: CompanyCopy | undefined;
  await inTransaction(shared!.url, async (client) => {
    await client.query("SET TRANSACTION READ ONLY");
    demo = await readCompany(client, DEMO_ORG_ID);
  });
  await inTransaction(target.url, (client) => fillDedicated(client, orgId, demo));
  await inTransaction(shared!.url, (client) => routeToDedicated(client, orgId, target.binding));
  console.log(`Done: its data is in ${target.name}, and the router sends it there (${target.binding}).`);
}
