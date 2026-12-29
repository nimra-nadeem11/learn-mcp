import type { Client } from "pg";
import { seedCompany } from "../scripts/seed-my-company.ts";
import type { Tx } from "../src/db";
import { importStatus } from "../src/imports";
import { listStock, listSuppliers, recordMovement, reorderForm } from "../src/inventory";
import { dashboard } from "../src/inventory-tools";
import { getPlaybook } from "../src/playbook";
import { createPurchaseOrder, getPurchaseOrder, listPurchaseOrders } from "../src/purchase-orders";
import { getSettings } from "../src/settings";
import { setCompany } from "./admin";

// The data matrix (book lesson 19.12): act as one company against EVERY table
// and EVERY query, and find nothing of another company's. Each function returns
// the problems it found, so planted-bugs.test.ts can prove that it finds them.

/** Company B's rows all carry this mark, so a leak is easy to spot in any answer. */
export const MARK = "Brightline";
/** The made-up user the matrix acts as. */
export const TEST_USER = "test_user";

/**
 * Company B: the distributor sample data with every name, note and SKU marked, a
 * marked playbook, a marked purchase order event and a marked import of the matrix's
 * own user, so a leak would show the mark in any answer.
 */
export async function seedBrightline(client: Client, orgId: string): Promise<void> {
  await seedCompany(client, orgId, "distributor");
  await setCompany(client, orgId);
  await client.query("UPDATE suppliers SET name = $2 || ' ' || name, notes = $2 WHERE org_id = $1", [orgId, MARK]);
  await client.query("UPDATE products SET name = $2 || ' ' || name, sku = 'BRT-' || sku WHERE org_id = $1", [orgId, MARK]);
  await client.query("UPDATE purchase_orders SET note = $2 WHERE org_id = $1", [orgId, MARK]);
  await client.query("UPDATE company_playbook SET reorder_rules = $2 WHERE org_id = $1", [orgId, `${MARK} rules`]);
  await client.query("INSERT INTO purchase_order_events (org_id, po_id, kind, actor, note) SELECT org_id, po_id, 'delivery_reminder', 'workflow', $2 FROM purchase_orders WHERE org_id = $1", [orgId, MARK]);
  const importId = crypto.randomUUID();
  await client.query("INSERT INTO stock_imports (org_id, import_id, kind, started_by, total_rows, status) VALUES ($1, $2, 'stock_count', $3, 1, 'done')", [orgId, importId, TEST_USER]);
  await client.query("INSERT INTO stock_import_rows (org_id, import_id, row_number, saved, reason) VALUES ($1, $2, 2, false, $3)", [orgId, importId, `${MARK} row`]);
}

/** Company A: the distributor sample data and an import of the matrix's user, unmarked. */
export async function seedPlain(client: Client, orgId: string): Promise<void> {
  await seedCompany(client, orgId, "distributor");
  await setCompany(client, orgId);
  const importId = crypto.randomUUID();
  await client.query("INSERT INTO stock_imports (org_id, import_id, kind, started_by, total_rows, status) VALUES ($1, $2, 'stock_count', $3, 1, 'done')", [orgId, importId, TEST_USER]);
  await client.query("INSERT INTO stock_import_rows (org_id, import_id, row_number, saved) VALUES ($1, $2, 2, true)", [orgId, importId]);
}

// ---------------------------------------------------------------- 1. every table

const READABLE = [
  "suppliers",
  "products",
  "stock_movements",
  "purchase_orders",
  "purchase_order_lines",
  "purchase_order_events",
  "company_settings",
  "company_playbook",
  "stock_imports",
  "stock_import_rows",
];

// A row for company $1 in each table the connector may write. The IDs don't exist,
// so without the policy the foreign key would complain instead: the matrix insists
// that it is the POLICY (42501) that refuses.
const FOREIGN_ROW: Record<string, string> = {
  suppliers: "INSERT INTO suppliers (org_id, name) VALUES ($1, 'x')",
  products: "INSERT INTO products (org_id, sku, name, unit_cost) VALUES ($1, 'X-1', 'x', 1)",
  stock_movements: "INSERT INTO stock_movements (org_id, product_id, qty_change, reason, created_by) VALUES ($1, 1, 1, 'adjust', 'x')",
  purchase_orders: "INSERT INTO purchase_orders (org_id, po_no, supplier_id, created_by) VALUES ($1, 999, 1, 'x')",
  purchase_order_lines: "INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, 1, 1, 1, 1)",
  purchase_order_events: "INSERT INTO purchase_order_events (org_id, po_id, kind, actor) VALUES ($1, 1, 'created', 'x')",
  company_settings: "INSERT INTO company_settings (org_id, approval_threshold, approval_wait_days, delivery_grace_days, updated_by) VALUES ($1, 1, 1, 1, 'x')",
  company_playbook: "INSERT INTO company_playbook (org_id, updated_by) VALUES ($1, 'x')",
  stock_imports: "INSERT INTO stock_imports (org_id, import_id, kind, started_by, total_rows) VALUES ($1, gen_random_uuid(), 'stock_count', 'x', 1)",
  stock_import_rows: "INSERT INTO stock_import_rows (org_id, import_id, row_number, saved) VALUES ($1, gen_random_uuid(), 2, true)",
};

/** Runs one statement that may fail, without losing the transaction. Returns the error code or the row count. */
async function attempt(client: Client, sql: string, params: unknown[]): Promise<{ code?: string; rows?: number }> {
  await client.query("SAVEPOINT attempt");
  try {
    const result = await client.query(sql, params);
    return { rows: result.rowCount ?? 0 };
  } catch (error) {
    return { code: (error as { code?: string }).code };
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
  }
}

/** Tries every table, as company `mine`, against company `theirs`. `client` is in a transaction as the role under test. */
export async function checkTables(client: Client, mine: string, theirs: string): Promise<string[]> {
  const problems: string[] = [];
  const count = async (sql: string, params: unknown[] = []) => (await client.query<{ n: number }>(sql, params)).rows[0]!.n;

  await setCompany(client, "");
  for (const table of READABLE) {
    if ((await count(`SELECT count(*)::int AS n FROM ${table}`)) !== 0) problems.push(`${table}: rows visible with no company set`);
  }
  await setCompany(client, mine);
  for (const table of READABLE) {
    if ((await count(`SELECT count(*)::int AS n FROM ${table}`)) === 0) problems.push(`${table}: the company can't see its own rows`);
    if ((await count(`SELECT count(*)::int AS n FROM ${table} WHERE org_id <> $1`, [mine])) !== 0) problems.push(`${table}: another company's rows visible`);
  }
  for (const [table, insert] of Object.entries(FOREIGN_ROW)) {
    if ((await attempt(client, insert, [theirs])).code !== "42501") problems.push(`${table}: the policy didn't refuse a row for another company`);
    // A table the connector may not UPDATE refuses with 42501 too: no grant.
    if ((await attempt(client, `UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [theirs, mine])).code !== "42501") {
      problems.push(`${table}: the policy didn't refuse moving a row to another company`);
    }
    if (((await attempt(client, `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [theirs])).rows ?? 0) !== 0) problems.push(`${table}: could update another company's rows`);
    if (((await attempt(client, `DELETE FROM ${table} WHERE org_id = $1`, [theirs])).rows ?? 0) !== 0) problems.push(`${table}: could delete another company's rows`);
    if ((await attempt(client, `TRUNCATE ${table} CASCADE`, [])).code !== "42501") problems.push(`${table}: could be emptied with TRUNCATE`);
  }
  return problems;
}

// ---------------------------------------------------------------- 2. every query

/** One of the queries behind the tools. */
export type Route = { name: string; run: (tx: Tx, orgId: string) => Promise<unknown> };

const EVERY_PRODUCT = { search: null, lowOnly: false, supplier: null, limit: 50, after: null };
const EVERY_PO = { status: null, supplier: null, limit: 25, before: null };
const manager = (orgId: string) => ({ orgId, userId: TEST_USER, role: "admin" });

async function failure(work: Promise<unknown>): Promise<string> {
  return work.then(
    () => "no error",
    (error: Error) => error.message,
  );
}

export const ROUTES: Route[] = [
  { name: "list_products", run: (tx, org) => listStock(tx, org, EVERY_PRODUCT) },
  { name: "list_products low only", run: (tx, org) => listStock(tx, org, { ...EVERY_PRODUCT, lowOnly: true }) },
  { name: "list_suppliers", run: listSuppliers },
  { name: "open_reorder_form", run: reorderForm },
  { name: "show_inventory_dashboard", run: dashboard },
  { name: "list_purchase_orders", run: (tx, org) => listPurchaseOrders(tx, org, EVERY_PO) },
  { name: "get_purchase_order PO-1", run: (tx, org) => getPurchaseOrder(tx, manager(org), 1) },
  { name: "get_purchase_order PO-2", run: (tx, org) => getPurchaseOrder(tx, manager(org), 2) },
  { name: "get_company_settings", run: getSettings },
  { name: "get_reorder_playbook", run: getPlaybook },
  { name: "get_import_status", run: (tx, org) => importStatus(tx, { orgId: org, userId: TEST_USER }, undefined) },
  // The writes, one query at a time: their lookups, their checks and their results.
  { name: "record_stock_movement", run: (tx, org) => recordMovement(tx, org, TEST_USER, { sku: "TEA-950", kind: "sale", quantity: 1, note: "" }) },
  { name: "record_stock_movement, unknown SKU", run: (tx, org) => failure(recordMovement(tx, org, TEST_USER, { sku: "NOPE-1", kind: "sale", quantity: 1, note: "" })) },
  { name: "create_purchase_order", run: (tx, org) => createPurchaseOrder(tx, org, TEST_USER, { supplier: "Karachi Tea Traders", lines: [{ sku: "TEA-950", quantity: 2 }], note: "" }) },
  { name: "create_purchase_order, unknown supplier", run: (tx, org) => failure(createPurchaseOrder(tx, org, TEST_USER, { supplier: "No Such Supplier", lines: [{ sku: "TEA-950", quantity: 1 }], note: "" })) },
];

/** Other companies' names used as input: the answer must be the one for a name that exists nowhere. */
export const PROBES: Route[] = [
  { name: "list_products by B's name", run: (tx, org) => listStock(tx, org, { ...EVERY_PRODUCT, search: MARK }) },
  { name: "list_products by B's supplier", run: (tx, org) => listStock(tx, org, { ...EVERY_PRODUCT, supplier: `${MARK} Karachi Tea Traders` }) },
  { name: "list_purchase_orders by B's supplier", run: (tx, org) => listPurchaseOrders(tx, org, { ...EVERY_PO, supplier: `${MARK} Karachi Tea Traders` }) },
  { name: "record_stock_movement on B's SKU", run: (tx, org) => failure(recordMovement(tx, org, TEST_USER, { sku: "BRT-TEA-950", kind: "sale", quantity: 1, note: "" })) },
  { name: "create_purchase_order to B's supplier", run: (tx, org) => failure(createPurchaseOrder(tx, org, TEST_USER, { supplier: `${MARK} Karachi Tea Traders`, lines: [{ sku: "TEA-950", quantity: 1 }], note: "" })) },
  { name: "create_purchase_order of B's SKU", run: (tx, org) => failure(createPurchaseOrder(tx, org, TEST_USER, { supplier: "Karachi Tea Traders", lines: [{ sku: "BRT-TEA-950", quantity: 1 }], note: "" })) },
];

/**
 * The matrix's check of one query, with row-level security ON: does the answer
 * hold anything of company B's, and does it hold company A's own data?
 */
export async function checkRoute(route: Route, tx: Tx, mine: string): Promise<string[]> {
  const answer = JSON.stringify(await route.run(tx, mine));
  const problems: string[] = [];
  if (answer.includes(MARK) || answer.includes("BRT-")) problems.push(`${route.name}: another company's data in the answer`);
  if (/"products":\[\]|"orders":\[\]|"suppliers":\[\]/.test(answer) || answer === "null" || answer === "[]") problems.push(`${route.name}: the company's own data is missing`);
  return problems;
}

/**
 * The check of the query ITSELF. It runs the query twice for the same company:
 * as the connector, where row-level security filters the rows, and as a role that
 * skips row-level security, where only the query's own org_id filter does. If the
 * two answers differ, the query was leaning on row-level security.
 */
export async function checkQueryAlone(route: Route, client: Client, mine: string): Promise<string[]> {
  const answerAs = async (role: "stockroom_app" | "postgres") => {
    await client.query("SAVEPOINT answer");
    await client.query(`SET LOCAL ROLE ${role}`);
    const answer = JSON.stringify(await route.run(client, mine));
    await client.query("ROLLBACK TO SAVEPOINT answer"); // the writes' rows too
    return answer;
  };
  await setCompany(client, mine);
  const filtered = await answerAs("stockroom_app");
  const unfiltered = await answerAs("postgres");
  return filtered === unfiltered ? [] : [`${route.name}: the query has no company filter of its own`];
}
