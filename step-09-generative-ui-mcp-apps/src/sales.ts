import { z } from "zod";
import type { Tx } from "./db";

// The sales data behind the read-only tools. Every query here is FIXED
// SQL that we wrote and reviewed; the model only picks WHICH query (an enum)
// and fills a few typed parameters. It can never send SQL of its own.
//
// Every query is scoped to the caller's company: org_id is always $1, and it
// always comes from the verified token (the tenant context), never from the model.
// Each function runs inside forTenant() (router.ts), where row-level security checks
// the company a second time, for the day one of these queries is wrong.

/** A value in a result row: numbers stay numbers, everything else is text. */
type Cell = string | number | null;
export type Row = Record<string, Cell>;

// Portable JSON Schema: Zod writes a plain union of types as one `type` list,
// such as ["string","number","null"], which some clients (Gemini, for one)
// refuse. A description on each branch makes Zod write separate `anyOf`
// branches instead, which every client understands.
const cellSchema = z.union([
  z.string().describe("Text, or a date as YYYY-MM-DD"),
  z.number().describe("A number: an amount in PKR or a count"),
  z.null().describe("No value"),
]);
const rowSchema = z.object({}).catchall(cellSchema);
const optionalDate = z.union([z.string().describe("A date, YYYY-MM-DD"), z.null().describe("Not limited")]);

// pg returns Postgres numeric and bigint as strings (they can be bigger than a
// JavaScript number). Our totals are PKR amounts and counts, well within range.
function tidy(rows: Record<string, unknown>[]): Row[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => {
        if (value === null || value === undefined) return [key, null];
        if (typeof value === "number") return [key, value];
        if (value instanceof Date) return [key, value.toISOString().slice(0, 10)];
        const text = String(value);
        return [key, /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text];
      }),
    ),
  );
}

// ---------------------------------------------------------------- describe_schema

export const tableSchema = z.object({
  name: z.string(),
  description: z.string(),
  rowsInYourCompany: z.number().int(),
  columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
  constraints: z.array(z.string()).describe("Primary key, foreign keys, UNIQUE and CHECK rules, as Postgres states them."),
});

export const schemaOutput = z.object({ tables: z.array(tableSchema) });

const TABLES: Record<string, string> = {
  customers: "One row per customer (a shop). Its city is stored here once.",
  categories: "One row per product category. Each name exists once per company.",
  products: "One row per product, with its category and today's catalog price (list_price, PKR).",
  orders: "One row per order: its number, date and customer.",
  order_items:
    "One row per product on an order: quantity and unit_price, the price actually charged that day. unit_price is a deliberate copy of the price, so past orders keep their price when the catalog changes.",
};

export async function describeSchema(tx: Tx, orgId: string): Promise<z.infer<typeof schemaOutput>> {
  const names = Object.keys(TABLES);
  const columns = await tx.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1)
     ORDER BY table_name, ordinal_position`,
    [names],
  );
  const constraints = await tx.query<{ table_name: string; definition: string }>(
    `SELECT c.conrelid::regclass::text AS table_name, pg_get_constraintdef(c.oid) AS definition
     FROM pg_constraint c
     -- contype n is a NOT NULL rule (Postgres 18 lists those too); the columns
     -- already say nullable or not, so leave them out to keep the answer small.
     WHERE c.conrelid::regclass::text = ANY($1) AND c.contype <> 'n'
     ORDER BY c.contype, c.conname`,
    [names],
  );
  // How many rows the CALLER's company has in each table (never other companies').
  const counts = await tx.query<{ table_name: string; n: number }>(
    `SELECT 'customers' AS table_name, count(*)::int AS n FROM customers WHERE org_id = $1
     UNION ALL SELECT 'categories', count(*)::int FROM categories WHERE org_id = $1
     UNION ALL SELECT 'products', count(*)::int FROM products WHERE org_id = $1
     UNION ALL SELECT 'orders', count(*)::int FROM orders WHERE org_id = $1
     UNION ALL SELECT 'order_items', count(*)::int FROM order_items WHERE org_id = $1`,
    [orgId],
  );
  return {
    tables: names.map((name) => ({
      name,
      description: TABLES[name]!,
      rowsInYourCompany: counts.rows.find((r) => r.table_name === name)?.n ?? 0,
      columns: columns.rows
        .filter((c) => c.table_name === name)
        .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
      constraints: constraints.rows.filter((c) => c.table_name === name).map((c) => c.definition),
    })),
  };
}

// ------------------------------------------------------- answer_business_question

/** The questions answer_business_question can answer. Each has one fixed query. */
export const QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "slow_moving_products",
  "price_history",
  "inactive_customers",
] as const;
export type Question = (typeof QUESTIONS)[number];

// The questions answer_business_question offers the model. Totals by month, product
// and customer are left out on purpose: get_sales_summary answers them with a chart
// (step 9), and with two tools for the same question the model kept picking the one
// without a chart. get_sales_summary still runs those three queries itself.
export const ASKABLE_QUESTIONS = [
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "slow_moving_products",
  "price_history",
  "inactive_customers",
] as const satisfies readonly Question[];

interface Params {
  from: string | null;
  to: string | null;
  limit: number;
}

// $1 org_id, $2 from (or null), $3 to (or null), $4 limit: the same four
// parameters for every query, so each one is easy to read and to review.
const IN_RANGE = "($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";
const LINE_TOTAL = "(i.unit_price * i.quantity)";
const ORDER_JOIN = "FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id";

const QUERIES: Record<Question, { title: string; sql: string }> = {
  monthly_revenue: {
    title: "Revenue and orders per month",
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders,
                 sum(${LINE_TOTAL})::numeric(14,2) AS revenue_pkr
          ${ORDER_JOIN}
          WHERE o.org_id = $1 AND ${IN_RANGE}
          GROUP BY month ORDER BY month LIMIT GREATEST($4, 36)`,
  },
  top_products: {
    title: "Top products by revenue",
    sql: `SELECT p.name AS product, sum(i.quantity)::int AS units_sold, sum(${LINE_TOTAL})::numeric(14,2) AS revenue_pkr
          ${ORDER_JOIN}
          JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE o.org_id = $1 AND ${IN_RANGE}
          GROUP BY p.name ORDER BY revenue_pkr DESC, product LIMIT $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    sql: `SELECT c.name AS customer, c.city, count(DISTINCT o.order_id)::int AS orders, sum(${LINE_TOTAL})::numeric(14,2) AS revenue_pkr
          ${ORDER_JOIN}
          JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1 AND ${IN_RANGE}
          GROUP BY c.name, c.city ORDER BY revenue_pkr DESC, customer LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    sql: `SELECT g.name AS category, sum(i.quantity)::int AS units_sold, sum(${LINE_TOTAL})::numeric(14,2) AS revenue_pkr
          ${ORDER_JOIN}
          JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          JOIN categories g ON g.org_id = p.org_id AND g.category_id = p.category_id
          WHERE o.org_id = $1 AND ${IN_RANGE}
          GROUP BY g.name ORDER BY revenue_pkr DESC LIMIT $4`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    sql: `SELECT c.city, count(DISTINCT c.customer_id)::int AS customers, sum(${LINE_TOTAL})::numeric(14,2) AS revenue_pkr
          ${ORDER_JOIN}
          JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1 AND ${IN_RANGE}
          GROUP BY c.city ORDER BY revenue_pkr DESC LIMIT $4`,
  },
  average_order_value: {
    title: "Average order value",
    sql: `SELECT count(*)::int AS orders, round(avg(order_total), 2) AS average_order_pkr,
                 min(order_total) AS smallest_order_pkr, max(order_total) AS largest_order_pkr
          FROM (SELECT o.order_id, sum(${LINE_TOTAL}) AS order_total
                ${ORDER_JOIN}
                WHERE o.org_id = $1 AND ${IN_RANGE}
                GROUP BY o.order_id) AS per_order
          LIMIT $4`,
  },
  repeat_customers: {
    title: "Customers by number of orders",
    sql: `SELECT c.name AS customer, count(*)::int AS orders, min(o.order_date) AS first_order, max(o.order_date) AS last_order
          FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1 AND ${IN_RANGE}
          GROUP BY c.name ORDER BY orders DESC, customer LIMIT $4`,
  },
  slow_moving_products: {
    title: "Slowest-selling products (fewest units)",
    sql: `SELECT p.name AS product, COALESCE(sum(i.quantity) FILTER (WHERE o.order_id IS NOT NULL), 0)::int AS units_sold
          FROM products p
          LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
          LEFT JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id AND ${IN_RANGE}
          WHERE p.org_id = $1
          GROUP BY p.name ORDER BY units_sold, product LIMIT $4`,
  },
  price_history: {
    title: "Prices charged per product, against today's catalog price",
    sql: `SELECT p.name AS product, p.list_price AS catalog_price_pkr,
                 min(i.unit_price) AS lowest_charged_pkr, max(i.unit_price) AS highest_charged_pkr,
                 count(DISTINCT i.unit_price)::int AS different_prices
          ${ORDER_JOIN}
          JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE o.org_id = $1 AND ${IN_RANGE}
          GROUP BY p.name, p.list_price ORDER BY different_prices DESC, product LIMIT $4`,
  },
  inactive_customers: {
    title: "Customers with the longest time since their last order",
    sql: `SELECT c.name AS customer, c.city, max(o.order_date) AS last_order,
                 (COALESCE($3::date, (SELECT max(order_date) FROM orders WHERE org_id = $1)) - max(o.order_date))::int AS days_since
          FROM customers c JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
          WHERE c.org_id = $1 AND ${IN_RANGE}
          GROUP BY c.name, c.city ORDER BY days_since DESC, customer LIMIT $4`,
  },
};

export const answerOutput = z.object({
  question: z.enum(QUESTIONS),
  title: z.string(),
  from: optionalDate.describe("The first day included, or null for all history."),
  to: optionalDate.describe("The last day included, or null for all history."),
  rows: z.array(rowSchema).describe("The answer, one object per row. Amounts are in PKR."),
});

export async function answerBusinessQuestion(tx: Tx, orgId: string, question: Question, params: Params): Promise<z.infer<typeof answerOutput>> {
  const { title, sql } = QUERIES[question];
  const result = await tx.query(sql, [orgId, params.from, params.to, params.limit]);
  return { question, title, from: params.from, to: params.to, rows: tidy(result.rows) };
}

// -------------------------------------------------------------- get_sales_summary

export const GROUPINGS = ["month", "product", "customer"] as const;
export type Grouping = (typeof GROUPINGS)[number];

// The same reviewed queries answer_business_question uses.
const SUMMARY_QUERY: Record<Grouping, Question> = { month: "monthly_revenue", product: "top_products", customer: "best_customers" };

export const summaryOutput = z.object({
  groupBy: z.enum(GROUPINGS),
  from: optionalDate.describe("The first day included, or null for all history."),
  to: optionalDate.describe("The last day included, or null for all history."),
  totalOrders: z.number().int().describe("All orders in the date range, including those in groups not listed."),
  totalRevenuePkr: z.number().describe("All revenue in the date range, including groups not listed."),
  rows: z.array(rowSchema).describe("One object per month (oldest first), product or customer (highest revenue first). Amounts are in PKR."),
});

export async function salesSummary(tx: Tx, orgId: string, groupBy: Grouping, params: Params): Promise<z.infer<typeof summaryOutput>> {
  const { rows } = await answerBusinessQuestion(tx, orgId, SUMMARY_QUERY[groupBy], params);
  const total = await tx.query<{ orders: number; revenue: string }>(
    `SELECT count(DISTINCT o.order_id)::int AS orders, COALESCE(sum(${LINE_TOTAL}), 0)::numeric(14,2) AS revenue
     ${ORDER_JOIN}
     WHERE o.org_id = $1 AND ${IN_RANGE}`,
    [orgId, params.from, params.to],
  );
  return { groupBy, from: params.from, to: params.to, totalOrders: total.rows[0]!.orders, totalRevenuePkr: Number(total.rows[0]!.revenue), rows };
}

// ----------------------------------------------------------------- compare_designs

export const COMPARISONS = ["customer_cities", "product_categories", "revenue_by_category"] as const;
export type Comparison = (typeof COMPARISONS)[number];

export const compareOutput = z.object({
  question: z.enum(COMPARISONS),
  flat: z.object({ explanation: z.string(), rows: z.array(rowSchema) }),
  normalized: z.object({ explanation: z.string(), rows: z.array(rowSchema) }),
  differences: z.array(z.string()).describe("What the flat spreadsheet gets wrong, in plain words."),
});

type Comparer = (tx: Tx, orgId: string) => Promise<z.infer<typeof compareOutput>>;

const COMPARERS: Record<Comparison, Comparer> = {
  // The update anomaly: a city stored on every order line can disagree with itself.
  async customer_cities(tx, orgId) {
    const flat = tidy(
      (
        await tx.query(
          `SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities,
                  count(DISTINCT customer_city)::int AS city_count
           FROM staging.flat_sales WHERE org_id = $1
           GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1 ORDER BY customer`,
          [orgId],
        )
      ).rows,
    );
    const normalized = tidy(
      (
        await tx.query(
          `SELECT name AS customer, city FROM customers
           WHERE org_id = $1 AND name IN (SELECT customer_name FROM staging.flat_sales WHERE org_id = $1
                                          GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1)
           ORDER BY customer`,
          [orgId],
        )
      ).rows,
    );
    return {
      question: "customer_cities",
      flat: { explanation: "Customers whose city differs between rows of the flat sheet (the city is repeated on every order line).", rows: flat },
      normalized: { explanation: "The same customers in the customers table, where the city is stored once.", rows: normalized },
      differences:
        flat.length === 0
          ? ["No customer has two cities in the flat sheet."]
          : flat.map((r) => `${r.customer} has ${r.city_count} cities in the flat sheet (${r.cities}); the normalized design stores one.`),
    };
  },

  // The same anomaly for products: a category name typed on every line.
  async product_categories(tx, orgId) {
    const flat = tidy(
      (
        await tx.query(
          `SELECT trim(u.product) AS product, string_agg(DISTINCT trim(u.category), ', ' ORDER BY trim(u.category)) AS categories,
                  count(DISTINCT trim(u.category))::int AS category_count
           FROM staging.flat_sales f
           CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ';'), string_to_array(f.category, ';')) AS u(product, category)
           WHERE f.org_id = $1
           GROUP BY trim(u.product) HAVING count(DISTINCT trim(u.category)) > 1 ORDER BY product`,
          [orgId],
        )
      ).rows,
    );
    const normalized = tidy(
      (
        await tx.query(
          `SELECT p.name AS product, g.name AS category
           FROM products p JOIN categories g ON g.org_id = p.org_id AND g.category_id = p.category_id
           WHERE p.org_id = $1 ORDER BY product`,
          [orgId],
        )
      ).rows,
    );
    return {
      question: "product_categories",
      flat: { explanation: "Products filed under more than one category name in the flat sheet.", rows: flat },
      normalized: { explanation: "Every product with its one category in the normalized tables.", rows: normalized },
      differences:
        flat.length === 0
          ? ["No product has two categories in the flat sheet."]
          : flat.map((r) => `${r.product} is filed as ${r.categories} in the flat sheet; the normalized design gives it one category.`),
    };
  },

  // The 1NF problem: cells holding "A; B" can't be added up, so a naive total
  // from the flat sheet silently leaves those orders out.
  async revenue_by_category(tx, orgId) {
    const flatResult = await tx.query(
      `SELECT category, count(*)::int AS lines, sum(unit_price::numeric * quantity::numeric)::numeric(14,2) AS revenue_pkr
       FROM staging.flat_sales
       WHERE org_id = $1 AND unit_price ~ '^[0-9.]+$' AND quantity ~ '^[0-9]+$'
       GROUP BY category ORDER BY revenue_pkr DESC`,
      [orgId],
    );
    const skipped = await tx.query<{ rows: number }>(
      `SELECT count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1 AND NOT (unit_price ~ '^[0-9.]+$' AND quantity ~ '^[0-9]+$')`,
      [orgId],
    );
    const normalizedResult = await tx.query(
      `SELECT g.name AS category, count(*)::int AS lines, sum(i.unit_price * i.quantity)::numeric(14,2) AS revenue_pkr
       FROM order_items i
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       JOIN categories g ON g.org_id = p.org_id AND g.category_id = p.category_id
       WHERE i.org_id = $1
       GROUP BY g.name ORDER BY revenue_pkr DESC`,
      [orgId],
    );
    const flat = tidy(flatResult.rows);
    const normalized = tidy(normalizedResult.rows);
    const total = (rows: Row[]) => rows.reduce((sum, r) => sum + Number(r.revenue_pkr ?? 0), 0);
    const missing = total(normalized) - total(flat);
    const extraNames = flat.map((r) => String(r.category)).filter((name) => !normalized.some((n) => n.category === name));
    return {
      question: "revenue_by_category",
      flat: { explanation: "Revenue per category added up straight from the flat sheet, the way a spreadsheet formula would.", rows: flat },
      normalized: { explanation: "Revenue per category from order_items, products and categories.", rows: normalized },
      differences: [
        `${skipped.rows[0]?.rows ?? 0} flat rows hold several products in one cell ("A; B"), so they can't be summed and drop out: the flat total is ${missing.toFixed(2)} PKR short.`,
        ...(extraNames.length > 0 ? [`The flat sheet has category names the normalized design merged: ${extraNames.join(", ")}.`] : []),
      ],
    };
  },
};

export async function compareDesigns(tx: Tx, orgId: string, question: Comparison): Promise<z.infer<typeof compareOutput>> {
  return COMPARERS[question](tx, orgId);
}
