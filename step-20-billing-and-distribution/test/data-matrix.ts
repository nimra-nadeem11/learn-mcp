import type { Client } from "pg";
import type { Tx } from "../src/db";
import { createOrder, listOrders } from "../src/orders";
import { COMPARISONS, GROUPINGS, QUESTIONS, answerBusinessQuestion, compareDesigns, describeSchema, salesSummary } from "../src/sales";
import { setCompany } from "./admin";
import { PANEL_KINDS, buildPanels, resolvePeriod, type PanelRequest } from "../src/dashboard";

// The data matrix (book lesson 19.12): act as one company against EVERY table
// and EVERY query, and find nothing of another company's. Each function returns
// the problems it found, so planted-bugs.test.ts can prove that it finds them.

/** Company B's rows all carry this mark, so a leak is easy to spot in any answer. */
export const MARK = "Brightline";

/** Who "caused" the orders the matrix saves (step 15 events carry it). */
export const TEST_CAUSE = { userId: "test_user", requestId: "00000000-0000-4000-8000-000000000000" };

/** Fills company B with big, clearly marked sales, so a leak would top every ranking. */
export async function seedBrightline(client: Client, orgId: string): Promise<void> {
  await setCompany(client, orgId);
  const id = async (sql: string, params: unknown[]) => Object.values((await client.query(sql, [orgId, ...params])).rows[0])[0] as number;
  const customer = await id("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, 'boss@brightline.example', $3) RETURNING customer_id", [`${MARK} Superstore`, `${MARK} City`]);
  const category = await id("INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id", [`${MARK} Goods`]);
  for (const [n, price] of [[1, 900_000], [2, 800_000]] as const) {
    const product = await id("INSERT INTO products (org_id, name, category_id, list_price) VALUES ($1, $2, $3, $4) RETURNING product_id", [`${MARK} Product ${n}`, category, price]);
    const order = await id("INSERT INTO orders (org_id, order_no, order_date, customer_id) VALUES ($1, $2, $3, $4) RETURNING order_id", [`SO-900${n}`, `2026-12-0${n}`, customer]);
    await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 500, $4)", [orgId, order, product, price]);
  }
  for (const [city, category] of [["One", "Goods"], ["Two", "Wares"]]) {
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
       VALUES ($1, 'SO-9001', '2026-12-01', $2, 'boss@brightline.example', $3, $4, $5, '900000', '500')`,
      [orgId, `${MARK} Superstore`, `${MARK} ${city}`, `${MARK} Product 1`, `${MARK} ${category}`],
    );
  }
}

// ---------------------------------------------------------------- 1. every table

const READABLE = ["customers", "categories", "products", "orders", "order_items", "staging.flat_sales"];

// A row for company $1 in each table the connector may write. The IDs don't
// exist, so without the policy the foreign key would complain instead: the
// matrix insists that it is the POLICY (42501) that refuses.
const FOREIGN_ROW: Record<string, string> = {
  customers: "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'x', 'x@x.example', 'x')",
  categories: "INSERT INTO categories (org_id, name) VALUES ($1, 'x')",
  products: "INSERT INTO products (org_id, name, category_id, list_price) VALUES ($1, 'x', 1, 1)",
  orders: "INSERT INTO orders (org_id, order_no, order_date, customer_id) VALUES ($1, 'x', '2026-01-01', 1)",
  order_items: "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 1, 1)",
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
    if ((await attempt(client, `UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [theirs, mine])).code !== "42501") {
      problems.push(`${table}: the policy didn't refuse moving a row to another company`);
    }
    if ((await attempt(client, `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [theirs])).rows !== 0) problems.push(`${table}: could update another company's rows`);
    if ((await attempt(client, `DELETE FROM ${table} WHERE org_id = $1`, [theirs])).rows !== 0) problems.push(`${table}: could delete another company's rows`);
    if ((await attempt(client, `TRUNCATE ${table} CASCADE`, [])).code !== "42501") problems.push(`${table}: could be emptied with TRUNCATE`);
  }
  return problems;
}

// ---------------------------------------------------------------- 2. every query

/** One of the queries behind the tools. */
export type Route = { name: string; run: (tx: Tx, orgId: string) => Promise<unknown> };

const ALL = { from: null, to: null, limit: 20 };
const EVERY_ORDER = { from: null, to: null, customer: null, product: null, limit: 20, cursor: null };

async function failure(work: Promise<unknown>): Promise<string> {
  return work.then(
    () => "no error",
    (error: Error) => error.message,
  );
}

export const ROUTES: Route[] = [
  { name: "describe_schema", run: describeSchema },
  ...QUESTIONS.map((q): Route => ({ name: `answer_business_question ${q}`, run: (tx, org) => answerBusinessQuestion(tx, org, q, ALL) })),
  ...COMPARISONS.map((q): Route => ({ name: `compare_designs ${q}`, run: (tx, org) => compareDesigns(tx, org, q) })),
  ...GROUPINGS.map((g): Route => ({ name: `get_sales_summary ${g}`, run: (tx, org) => salesSummary(tx, org, g, ALL) })),
  { name: "list_orders", run: (tx, org) => listOrders(tx, org, EVERY_ORDER) },
  // create_order, one query at a time: its two lookups, its suggestions, its numbering and its price copy.
  { name: "create_order, unknown customer", run: (tx, org) => failure(createOrder(tx, org, { customer: "No Such Shop", date: null, items: [{ product: "Black Tea 950g", quantity: 1 }], cause: TEST_CAUSE })) },
  { name: "create_order, unknown product", run: (tx, org) => failure(createOrder(tx, org, { customer: "Rehman Traders", date: null, items: [{ product: "No Such Product", quantity: 1 }], cause: TEST_CAUSE })) },
  // Without eventIds: they are random, so they differ between the two runs being compared.
  { name: "create_order, saved", run: async (tx, org) => { const { eventIds: _, ...order } = await createOrder(tx, org, { customer: "Rehman Traders", date: "2026-12-01", items: [{ product: "Black Tea 950g", quantity: 2 }], cause: TEST_CAUSE }); return order; } },
  // Step 19: show_dashboard's panels, every kind, all time. userId is a made-up user:
  // the imports panel then has nothing of its own, and must find nothing of B's either.
  ...PANEL_KINDS.map((kind): Route => ({
    name: `show_dashboard ${kind}`,
    run: (tx, org) => buildPanels(tx, { orgId: org, userId: "test_user" }, resolvePeriod("all_time"), [(kind === "breakdown" ? { kind, by: "customer" } : { kind }) as PanelRequest], new Date("2026-12-28T00:00:00Z")),
  })),
];

/** Other companies' names used as input: the answer must be the one for a name that exists nowhere. */
export const PROBES: Route[] = [
  { name: "list_orders by customer", run: (tx, org) => listOrders(tx, org, { ...EVERY_ORDER, customer: MARK }) },
  { name: "list_orders by product", run: (tx, org) => listOrders(tx, org, { ...EVERY_ORDER, product: MARK }) },
  { name: "create_order for a customer", run: (tx, org) => failure(createOrder(tx, org, { customer: `${MARK} Superstore`, date: null, items: [{ product: "Black Tea 950g", quantity: 1 }], cause: TEST_CAUSE })) },
  { name: "create_order of a product", run: (tx, org) => failure(createOrder(tx, org, { customer: "Rehman Traders", date: null, items: [{ product: `${MARK} Product 1`, quantity: 1 }], cause: TEST_CAUSE })) },
];

/**
 * The matrix's check of one query, with row-level security ON: does the answer
 * hold anything of company B's, and does it hold company A's own data?
 */
export async function checkRoute(route: Route, tx: Tx, mine: string): Promise<string[]> {
  const answer = JSON.stringify(await route.run(tx, mine));
  const problems: string[] = [];
  if (answer.includes(MARK)) problems.push(`${route.name}: another company's data in the answer`);
  if (/"rows":\[\]|"orders":\[\]/.test(answer)) problems.push(`${route.name}: the company's own data is missing`);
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
    await client.query("ROLLBACK TO SAVEPOINT answer"); // create_order's row too
    return answer;
  };
  await setCompany(client, mine);
  const filtered = await answerAs("stockroom_app");
  const unfiltered = await answerAs("postgres");
  return filtered === unfiltered ? [] : [`${route.name}: the query has no company filter of its own`];
}
