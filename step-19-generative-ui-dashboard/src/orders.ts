import { z } from "zod";
import type { Tx } from "./db";
import { emitOrderEvents, type EventCause } from "./events";
import { RecoverableError } from "./tool-errors";

// Orders: reading them a page at a time, and recording a new one. Like
// sales.ts, every query here is fixed SQL, org_id is always $1 and always the
// company in the verified token. Every function runs inside forTenant() (router.ts).

// -------------------------------------------------------------------- list_orders

export const PAGE_MAX = 50;

export interface OrderFilters {
  from: string | null;
  to: string | null;
  customer: string | null;
  product: string | null;
  limit: number;
  cursor: string | null;
}

export const orderSummarySchema = z.object({
  orderNo: z.string().describe("The order's number, such as SO-1018."),
  date: z.string().describe("The order date, YYYY-MM-DD."),
  customer: z.string(),
  city: z.string(),
  products: z.number().int().describe("How many different products are on the order."),
  totalPkr: z.number().describe("The order's total in PKR."),
});

export const listOrdersOutput = z.object({
  matchingOrders: z.number().int().describe("How many orders match the filters, on all pages together."),
  matchingTotalPkr: z.number().describe("The total of all matching orders in PKR, on all pages together."),
  orders: z.array(orderSummarySchema).describe("This page of orders, newest first."),
  nextCursor: z
    .union([z.string().describe("Pass this as cursor, with the same filters, to get the next page"), z.null().describe("This is the last page")])
    .describe("Where the next page starts."),
});

// The cursor is the last row of the page (its date and id), so the next page
// starts right after it, even if new orders arrived in between. An OFFSET would
// skip or repeat rows then, and gets slower with every page. The cursor is not a
// secret and gives no access: row-level security still decides what is returned.
function encodeCursor(date: string, orderId: number): string {
  return btoa(`${date}|${orderId}`).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { date: string; orderId: number } {
  try {
    const match = /^(\d{4}-\d{2}-\d{2})\|(\d{1,9})$/.exec(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")));
    if (match && z.iso.date().safeParse(match[1]).success) return { date: match[1]!, orderId: Number(match[2]) };
  } catch {
    // Not base64: the same answer as any other broken cursor.
  }
  throw new RecoverableError(
    "That cursor isn't valid. Use nextCursor exactly as the last page returned it, or leave cursor out to start from the newest order.",
  );
}

// strpos() looks for plain text, so a % or _ in the model's input is only a character.
const MATCHES = `o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)
  AND ($4::text IS NULL OR strpos(lower(c.name), lower($4)) > 0)
  AND ($5::text IS NULL OR EXISTS (
        SELECT 1 FROM order_items fi JOIN products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
        WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND strpos(lower(fp.name), lower($5)) > 0))`;

// Each order with its customer and the total of its lines.
const ORDERS_WITH_TOTALS = `FROM orders o
  JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS products, COALESCE(sum(i.unit_price * i.quantity), 0)::numeric(14,2) AS total
    FROM order_items i WHERE i.org_id = o.org_id AND i.order_id = o.order_id) AS t`;

export async function listOrders(tx: Tx, orgId: string, filters: OrderFilters): Promise<z.infer<typeof listOrdersOutput>> {
  const after = filters.cursor === null ? null : decodeCursor(filters.cursor);
  const params = [orgId, filters.from, filters.to, filters.customer, filters.product];

  const all = await tx.query<{ orders: number; total: string }>(
    `SELECT count(*)::int AS orders, COALESCE(sum(t.total), 0)::numeric(14,2) AS total
     ${ORDERS_WITH_TOTALS}
     WHERE ${MATCHES}`,
    params,
  );
  // One row more than the page, only to learn whether there is a next page.
  const page = await tx.query<{ order_id: number; order_no: string; date: string; customer: string; city: string; products: number; total: string }>(
    `SELECT o.order_id, o.order_no, to_char(o.order_date, 'YYYY-MM-DD') AS date, c.name AS customer, c.city, t.products, t.total
     ${ORDERS_WITH_TOTALS}
     WHERE ${MATCHES}
       AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8`,
    [...params, after?.date ?? null, after?.orderId ?? null, filters.limit + 1],
  );
  const rows = page.rows.slice(0, filters.limit);
  const last = rows.at(-1);
  return {
    matchingOrders: all.rows[0]!.orders,
    matchingTotalPkr: Number(all.rows[0]!.total),
    orders: rows.map((r) => ({ orderNo: r.order_no, date: r.date, customer: r.customer, city: r.city, products: r.products, totalPkr: Number(r.total) })),
    nextCursor: page.rows.length > filters.limit && last ? encodeCursor(last.date, last.order_id) : null,
  };
}

// ----------------------------------------------------------------- open_order_form

// The order form's drop-downs: the company's own customers and products, so the
// user picks names that exist instead of typing them. Capped, so a big catalog
// can't swell the tool result past what a host accepts (the form then says so).
export const FORM_LIST_MAX = 200;

export const orderFormOutput = z.object({
  customers: z.array(z.object({ name: z.string(), city: z.string() })).describe("The company's customers, by name."),
  products: z.array(z.object({ name: z.string(), listPricePkr: z.number() })).describe("The company's catalog, by name, with today's price in PKR."),
  truncated: z.boolean().describe(`True if the company has more than ${FORM_LIST_MAX} customers or products, so not all are listed.`),
});

export async function orderFormOptions(tx: Tx, orgId: string): Promise<z.infer<typeof orderFormOutput>> {
  // One more than the cap, to know whether anything was left out.
  const customers = await tx.query<{ name: string; city: string }>(
    "SELECT name, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2",
    [orgId, FORM_LIST_MAX + 1],
  );
  const products = await tx.query<{ name: string; list_price: string }>(
    "SELECT name, list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT $2",
    [orgId, FORM_LIST_MAX + 1],
  );
  return {
    customers: customers.rows.slice(0, FORM_LIST_MAX),
    products: products.rows.slice(0, FORM_LIST_MAX).map((p) => ({ name: p.name, listPricePkr: Number(p.list_price) })),
    truncated: customers.rows.length > FORM_LIST_MAX || products.rows.length > FORM_LIST_MAX,
  };
}

// ------------------------------------------------------------------- create_order

export interface NewOrder {
  customer: string;
  date: string | null;
  items: { product: string; quantity: number }[];
  /** Set by submit_draft (step 11): the draft this order comes from, so a retry can't save it twice. */
  draftId?: string;
  /** Set by the import consumer (step 12): the import row this order comes from, so a retried batch can't save it twice. */
  importRow?: ImportRowKey;
  /** Step 15: who caused the order (the tenant envelope's user and request), carried on its events. */
  cause: EventCause;
}

/** One row of one bulk import: the key that keeps a retried queue message from saving it twice. */
export interface ImportRowKey {
  importId: string;
  row: number;
}

export const createOrderOutput = z.object({
  orderNo: z.string().describe("The new order's number."),
  date: z.string().describe("The order date, YYYY-MM-DD."),
  customer: z.string(),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int(), unitPricePkr: z.number(), lineTotalPkr: z.number() })),
  totalPkr: z.number(),
});

/**
 * createOrder's answer: the order, whether it had already been saved for this draft,
 * and the events it wrote to the outbox (none when it was already recorded). A tool
 * strips the last two before it answers.
 */
export type CreateOrderResult = z.infer<typeof createOrderOutput> & { alreadyRecorded: boolean; eventIds: string[] };

// A name that isn't there gets ONE answer, whether it exists nowhere or only in
// another company: a different answer would reveal what other companies sell and
// to whom (book lesson 19.10). The suggestions are the caller's own names.
async function notFound(tx: Tx, orgId: string, kind: "customer" | "product", name: string): Promise<RecoverableError> {
  const table = kind === "customer" ? "customers" : "products"; // one of our two names, never input
  const { rows } = await tx.query<{ name: string }>(
    `SELECT name FROM ${table} WHERE org_id = $1
     ORDER BY strpos(lower(name), lower(split_part(trim($2), ' ', 1))) > 0 DESC, name LIMIT 10`,
    [orgId, name],
  );
  const known = rows.length === 0 ? `Your company has no ${table} yet.` : `Your company's ${table} include: ${rows.map((r) => r.name).join(", ")}.`;
  return new RecoverableError(`No ${kind} called "${name}" was found, so no order was created. ${known} Ask the user which one they mean, then try again.`);
}

/**
 * Records an order and its lines. It runs in forTenant()'s single transaction,
 * so either the order and every line are saved, or nothing is.
 */
export async function createOrder(tx: Tx, orgId: string, order: NewOrder): Promise<CreateOrderResult> {
  // "Today" is the shop's day. The Worker and Neon run in UTC, five hours behind Pakistan.
  const day = await tx.query<{ date: string; future: boolean }>(
    `SELECT to_char(COALESCE($1::date, today), 'YYYY-MM-DD') AS date, COALESCE($1::date, today) > today AS future
     FROM (SELECT (now() AT TIME ZONE 'Asia/Karachi')::date AS today) AS t`,
    [order.date],
  );
  const { date, future } = day.rows[0]!;
  if (future) {
    throw new RecoverableError(`The order date ${date} is in the future, so no order was created. Use today's date or an earlier one, or leave the date out for today.`);
  }

  const customer = await findCustomer(tx, orgId, order.customer);

  const lines: { productId: number; quantity: number }[] = [];
  for (const item of order.items) {
    const { productId } = await findProduct(tx, orgId, item.product);
    if (lines.some((l) => l.productId === productId)) {
      throw new RecoverableError(`"${item.product}" is on the order twice, so no order was created. List each product once, with its total quantity.`);
    }
    lines.push({ productId, quantity: item.quantity });
  }
  return saveOrder(tx, orgId, { date, customerId: customer.customerId, customerName: customer.name, lines, draftId: order.draftId, importRow: order.importRow, cause: order.cause });
}

/** The one customer with this name in the company, or a recoverable error. */
async function findCustomer(tx: Tx, orgId: string, name: string): Promise<{ customerId: number; name: string }> {
  const customer = await tx.query<{ customer_id: number; name: string }>(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND lower(name) = lower(trim($2)) ORDER BY customer_id LIMIT 2",
    [orgId, name],
  );
  if (customer.rows.length === 0) throw await notFound(tx, orgId, "customer", name);
  if (customer.rows.length > 1) {
    // Names aren't unique (emails are), so never guess which shop was meant.
    throw new RecoverableError(`Two customers are called "${name}", so no order was created. Tell the user their names must differ before an order can be recorded here.`);
  }
  return { customerId: customer.rows[0]!.customer_id, name: customer.rows[0]!.name };
}

/** The product with this name in the company's catalog, or a recoverable error. */
async function findProduct(tx: Tx, orgId: string, name: string): Promise<{ productId: number; name: string }> {
  const product = await tx.query<{ product_id: number; name: string }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = lower(trim($2)) ORDER BY product_id LIMIT 1",
    [orgId, name],
  );
  const row = product.rows[0];
  if (row === undefined) throw await notFound(tx, orgId, "product", name);
  return { productId: row.product_id, name: row.name };
}

/**
 * For add_to_draft (step 11): checks the names against the company's own lists
 * before they go into the draft, and returns them as the catalog spells them. The
 * same checks run again when the draft is submitted, because the lists can change.
 */
export async function catalogNames(tx: Tx, orgId: string, customer: string | null, products: string[]): Promise<{ customer: string | null; products: string[] }> {
  // The message from notFound() says "so no order was created"; here nothing was added.
  const forDraft = (error: unknown) => {
    if (error instanceof RecoverableError) return new RecoverableError(error.message.replace("so no order was created", "so nothing was added to the draft"));
    return error;
  };
  try {
    const found = customer === null ? null : (await findCustomer(tx, orgId, customer)).name;
    const names: string[] = [];
    for (const product of products) names.push((await findProduct(tx, orgId, product)).name);
    return { customer: found, products: names };
  } catch (error) {
    throw forDraft(error);
  }
}

/** The order already saved for this draft, as createOrder would have returned it, or null. */
async function orderForDraft(tx: Tx, orgId: string, draftId: string): Promise<z.infer<typeof createOrderOutput> | null> {
  const order = await tx.query<{ order_id: number; order_no: string; date: string; customer: string }>(
    `SELECT o.order_id, o.order_no, to_char(o.order_date, 'YYYY-MM-DD') AS date, c.name AS customer
     FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.draft_id = $2`,
    [orgId, draftId],
  );
  const found = order.rows[0];
  if (!found) return null;
  const items = await tx.query<{ name: string; quantity: number; unit_price: string; line_total: string }>(
    `SELECT p.name, i.quantity, i.unit_price, i.unit_price * i.quantity AS line_total
     FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = $1 AND i.order_id = $2 ORDER BY p.name`,
    [orgId, found.order_id],
  );
  const saved = items.rows.map((r) => ({ product: r.name, quantity: r.quantity, unitPricePkr: Number(r.unit_price), lineTotalPkr: Number(r.line_total) }));
  return { orderNo: found.order_no, date: found.date, customer: found.customer, items: saved, totalPkr: saved.reduce((sum, l) => sum + l.lineTotalPkr, 0) };
}

/** The writes, after every name has been checked. Exported so a test can make the second one fail. */
export async function saveOrder(
  tx: Tx,
  orgId: string,
  order: {
    date: string;
    customerId: number;
    customerName: string;
    lines: { productId: number; quantity: number }[];
    draftId?: string | undefined;
    importRow?: ImportRowKey | undefined;
    cause: EventCause;
  },
): Promise<CreateOrderResult> {
  // Order numbers count up within a company. Two orders at the same moment would
  // both read the same "last number", so this lock makes the second one wait for
  // the first to commit. It is let go when the transaction ends.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('order_no:' || $1, 0))", [orgId]);

  // A draft that was already saved (its reply was lost, and submit_draft was called
  // again): return that order instead of recording a second one. The lock above
  // means a second submit at the same moment waits here, then sees the first one.
  if (order.draftId) {
    const existing = await orderForDraft(tx, orgId, order.draftId);
    if (existing) return { ...existing, alreadyRecorded: true, eventIds: [] };
  }
  const next = await tx.query<{ order_no: string }>(
    `SELECT 'SO-' || (COALESCE(max(substr(order_no, 4)::bigint), 1000) + 1) AS order_no
     FROM orders WHERE org_id = $1 AND order_no ~ '^SO-[0-9]{1,15}$'`,
    [orgId],
  );
  const orderNo = next.rows[0]!.order_no;

  const inserted = await tx.query<{ order_id: number }>(
    "INSERT INTO orders (org_id, order_no, order_date, customer_id, draft_id, import_id, import_row) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING order_id",
    [orgId, orderNo, order.date, order.customerId, order.draftId ?? null, order.importRow?.importId ?? null, order.importRow?.row ?? null],
  );
  // The price is copied from the catalog HERE, by the server, as step 5 designed.
  // The tool has no price input, so the model can't set or invent one.
  const items = await tx.query<{ name: string; quantity: number; unit_price: string; line_total: string }>(
    `WITH new_lines AS (
       INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, $2, p.product_id, l.quantity, p.list_price
       FROM unnest($3::int[], $4::int[]) AS l(product_id, quantity)
       JOIN products p ON p.org_id = $1 AND p.product_id = l.product_id
       RETURNING product_id, quantity, unit_price
     )
     SELECT p.name, n.quantity, n.unit_price, n.unit_price * n.quantity AS line_total
     FROM new_lines n JOIN products p ON p.org_id = $1 AND p.product_id = n.product_id
     ORDER BY p.name`,
    [orgId, inserted.rows[0]!.order_id, order.lines.map((l) => l.productId), order.lines.map((l) => l.quantity)],
  );
  const saved = items.rows.map((r) => ({ product: r.name, quantity: r.quantity, unitPricePkr: Number(r.unit_price), lineTotalPkr: Number(r.line_total) }));
  const totalPkr = saved.reduce((sum, l) => sum + l.lineTotalPkr, 0);
  // Step 15: the order's events, in this same transaction (the transactional outbox).
  // If anything after this fails, the order AND its events roll back together.
  const eventIds = await emitOrderEvents(tx, orgId, order.cause, { orderNo, date: order.date, customer: order.customerName, totalPkr });
  return { orderNo, date: order.date, customer: order.customerName, items: saved, totalPkr, alreadyRecorded: false, eventIds };
}
