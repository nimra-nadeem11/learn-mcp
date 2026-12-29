import { beforeAll, describe, expect, it, vi } from "vitest";
import { findSecurityGaps } from "../scripts/check-database.ts";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { forTenant } from "../src/router";
import { saveOrder } from "../src/orders";
import { asRole, setCompany } from "./admin";
import { MARK, PROBES, ROUTES, checkQueryAlone, checkRoute, checkTables, seedBrightline } from "./data-matrix";
import { addMember, callTool, connect, rpc, signUp, type User } from "./helpers";
import { testEmbed, toSqlVector } from "../src/embedding";
import { replaceDocument, splitIntoPassages } from "../src/policies";

// Company A has the demo data; company B, "Brightline", has big, marked sales.
let a: User;
let b: User;
let tokenA = "";
let tokenB = "";

beforeAll(async () => {
  a = await signUp("Matrix A");
  b = await signUp("Matrix B");
  await asRole("stockroom_owner", (client) => seedCompany(client, a.personalOrgId));
  await asRole("stockroom_owner", (client) => seedBrightline(client, b.personalOrgId));
  // Brightline's policies and product descriptions are marked too, so a search that
  // leaked would show the mark.
  await asRole("stockroom_owner", async (client) => {
    await setCompany(client, b.personalOrgId);
    const passages = splitIntoPassages(`1. ${MARK} customers get 50% off every order.\n2. ${MARK} returns are free for a year.`);
    await replaceDocument(client, b.personalOrgId, { documentId: "discounts", title: `${MARK} discounts`, updatedBy: "test" }, passages, await testEmbed(passages.map((p) => p.content)));
    const [v] = await testEmbed([`${MARK} product for keeping vaccines cold`]);
    await client.query("UPDATE products SET description = $2, description_embedding = $3::vector WHERE org_id = $1", [b.personalOrgId, `${MARK} product for keeping vaccines cold`, toSqlVector(v!)]);
  });
  // Step 19: an import and a report run for each company, so the dashboard's imports and
  // reports panels have their own rows to show, and B's carry the mark. The import is
  // the matrix's made-up user's (data-matrix.ts), as the panel shows only one's own.
  for (const [orgId, label] of [[a.personalOrgId, "done"], [b.personalOrgId, `${MARK} stage`]] as const) {
    await asRole("stockroom_owner", async (client) => {
      await setCompany(client, orgId);
      await client.query("INSERT INTO imports (org_id, import_id, started_by, total_rows, status) VALUES ($1, gen_random_uuid(), 'test_user', 1, 'done')", [orgId]);
      await client.query("INSERT INTO reports (org_id, run_id, started_by, year, status, stage) VALUES ($1, gen_random_uuid(), 'test_user', 2026, 'failed', $2)", [orgId, label]);
    });
  }
  tokenA = await connect(a);
  tokenB = await connect(b);
});

describe("the database's own rules", () => {
  it("gives the connector role no BYPASSRLS and no superuser", async () => {
    const role = await asRole("postgres", async (c) => (await c.query("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'stockroom_app'")).rows[0]);
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false });
  });

  it("has no gap in policies, grants, views, functions or TRUNCATE", async () => {
    expect(await asRole("postgres", findSecurityGaps)).toEqual([]);
  });

  it("doesn't let the connector change the schema", async () => {
    for (const sql of [
      "CREATE TABLE public.mine (id int)",
      "ALTER TABLE orders ADD COLUMN extra text",
      "DROP TABLE orders",
      "ALTER TABLE orders DISABLE ROW LEVEL SECURITY",
      "DROP POLICY tenant_isolation ON orders",
      "SELECT * FROM schema_migrations",
    ]) {
      await expect(asRole("stockroom_app", (c) => c.query(sql), { keep: false }), sql).rejects.toMatchObject({ code: "42501" });
    }
  });
});

describe("data matrix: every table", () => {
  it("keeps the connector inside its company, in both directions", async () => {
    expect(await asRole("stockroom_app", (c) => checkTables(c, a.personalOrgId, b.personalOrgId), { keep: false })).toEqual([]);
    expect(await asRole("stockroom_app", (c) => checkTables(c, b.personalOrgId, a.personalOrgId), { keep: false })).toEqual([]);
  });

  it("holds the tables' owner too (FORCE)", async () => {
    expect(await asRole("stockroom_owner", (c) => checkTables(c, a.personalOrgId, b.personalOrgId), { keep: false })).toEqual([]);
  });
});

describe("data matrix: every query", () => {
  it.each(ROUTES)("$name: only the company's own data", async (route) => {
    const check = asRole("stockroom_app", async (c) => (await setCompany(c, a.personalOrgId), checkRoute(route, c, a.personalOrgId)), { keep: false });
    expect(await check).toEqual([]);
  });

  it.each([...ROUTES, ...PROBES])("$name: the query filters by company itself", async (route) => {
    expect(await asRole("postgres", (c) => checkQueryAlone(route, c, a.personalOrgId), { keep: false })).toEqual([]);
  });
});

describe("data matrix: every tool, signed in", () => {
  // One entry per tool: a new tool without one fails the first test below.
  const CALLS: Record<string, Record<string, unknown>[]> = {
    describe_schema: [{}],
    answer_business_question: [{ question: "repeat_customers" }, { question: "slow_moving_products" }, { question: "revenue_by_city" }],
    compare_designs: [{ question: "customer_cities" }, { question: "product_categories" }, { question: "revenue_by_category" }],
    list_orders: [{}, { customer: MARK }, { product: MARK }],
    get_sales_summary: [{ groupBy: "month" }, { groupBy: "product" }, { groupBy: "customer" }],
    open_order_form: [{}],
    create_order: [{ customer: `No ${MARK.slice(0, 3)} shop`, items: [{ product: "Black Tea 950g", quantity: 1 }] }],
    list_company_members: [{}],
    list_my_companies: [{}],
    get_company_settings: [{}],
    update_company_settings: [{ fiscalYearStartMonth: 1 }],
    update_company_playbook: [{ salesTargets: "Monthly target 1,000,000 PKR." }],
    invite_member: [{ email: "matrix-guest@example.com" }],
    remove_member: [{ email: "nobody@example.com" }],
    search_sales_policy: [{ question: `Do ${MARK} customers get 50% off?` }, { question: "discount" }],
    find_products: [{ request: `${MARK} product for keeping vaccines cold` }],
    add_policy_document: [{ documentId: "discounts", title: "Discounts", text: `1. No ${MARK.slice(0, 3)} discounts here.` }],
    // Step 11: B's names must get the same "not found" as names that exist nowhere,
    // and A's draft must never show anything of B's.
    add_to_draft: [{ customer: `No ${MARK.slice(0, 3)} shop` }, { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 1 }] }],
    view_draft: [{}],
    submit_draft: [{}],
    clear_draft: [{}],
    // Step 12: an import names B's customer, and A's status shows nothing of B's.
    bulk_import_orders: [{ csv: `date,customer,product,quantity\n,No ${MARK.slice(0, 3)} shop,Black Tea 950g,1\n` }],
    get_import_status: [{}],
    // Step 13: A builds its own report; A's status and approval never show B's customers or products.
    start_sales_report: [{ year: 2026 }],
    get_report_status: [{}],
    approve_report: [{ runId: "00000000-0000-4000-8000-000000000000" }],
    // Step 14: a report over a run of months (a task where supported), and the fallback confirmation.
    generate_sales_report: [{ fromMonth: "2026-01", toMonth: "2026-06" }],
    confirm_report: [{ runId: "00000000-0000-4000-8000-000000000000", confirmed: false }],
    cancel_sales_report: [{ runId: "00000000-0000-4000-8000-000000000000" }],
    // Step 15: A's events never show anything of B's (B's orders carry the mark).
    list_recent_events: [{}, { type: "all", limit: 50, sinceDays: 30 }],
    // Step 19: every panel, for all time and for a period, never shows B's mark.
    show_dashboard: [
      { period: "all_time", panels: [{ kind: "kpis" }, { kind: "trend" }, { kind: "forecast" }, { kind: "orders" }, { kind: "watchlist" }, { kind: "draft" }] },
      { period: "all_time", panels: [{ kind: "breakdown", by: "product" }, { kind: "breakdown", by: "customer" }, { kind: "breakdown", by: "category" }, { kind: "breakdown", by: "city" }, { kind: "imports" }, { kind: "reports" }] },
      { period: "last_12_months", panels: [{ kind: "kpis" }, { kind: "breakdown", by: "city" }] },
    ],
    // Step 20: A's plan and usage, and a checkout for A, never show anything of B's.
    get_my_plan: [{}],
    upgrade_plan: [{ plan: "pro" }],
  };

  it("covers every tool the server has", async () => {
    const { result } = await rpc(tokenA, "tools/list", {});
    expect(result.tools.map((t: { name: string }) => t.name).sort()).toEqual(Object.keys(CALLS).sort());
  });

  it("never shows company A anything of company B's", async () => {
    for (const [tool, calls] of Object.entries(CALLS)) {
      for (const args of calls) expect(JSON.stringify((await callTool(tokenA, tool, args)).result), `${tool} ${JSON.stringify(args)}`).not.toContain(MARK);
    }
    // About 40 calls in a row: 2 s alone, but past vitest's 5 s default when the whole
    // suite runs on 4 workers (it timed out once on 2026-12-28; it never found a leak).
  }, 30_000);

  it("gives another company's customer and product the same answer as names that exist nowhere", async () => {
    const order = async (customer: string, product: string) =>
      (await callTool(tokenA, "create_order", { customer, items: [{ product, quantity: 1 }] })).result.content[0].text as string;
    const nowhere = "Nowhere Xyz";
    expect((await order(`${MARK} Superstore`, "Black Tea 950g")).replace(`${MARK} Superstore`, "?")).toBe((await order(nowhere, "Black Tea 950g")).replace(nowhere, "?"));
    expect((await order("Rehman Traders", `${MARK} Product 1`)).replace(`${MARK} Product 1`, "?")).toBe((await order("Rehman Traders", nowhere)).replace(nowhere, "?"));
  });

  it("gives add_to_draft the same answer for another company's names as for names that exist nowhere", async () => {
    // A second user of company A: the calls above used up most of the first user's
    // 20 changes a minute (step 11's rate limit), and this test is about names.
    const colleague = await signUp("Matrix A Colleague");
    await addMember(colleague, a.personalOrgId, "member");
    const colleagueToken = await connect(colleague, a.personalOrgId);
    const add = async (args: Record<string, unknown>) => (await callTool(colleagueToken, "add_to_draft", args)).result.content[0].text as string;
    const nowhere = "Nowhere Xyz";
    expect((await add({ customer: `${MARK} Superstore` })).replace(`${MARK} Superstore`, "?")).toBe((await add({ customer: nowhere })).replace(nowhere, "?"));
    const product = (name: string) => ({ items: [{ product: name, quantity: 1 }] });
    expect((await add(product(`${MARK} Product 1`))).replace(`${MARK} Product 1`, "?")).toBe((await add(product(nowhere))).replace(nowhere, "?"));
  });

  it("keeps the answers apart when both companies call at the same time", async () => {
    const calls = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? tokenA : tokenB)).map((token) => callTool(token, "list_orders", { limit: 3 }));
    const answers = await Promise.all(calls);
    answers.forEach((answer, i) => {
      expect(answer.result.isError, JSON.stringify(answer.result.content)).toBeFalsy();
      const customers = answer.result.structuredContent.orders.map((o: { customer: string }) => o.customer) as string[];
      expect(customers.length).toBeGreaterThan(0);
      for (const customer of customers) expect(customer.includes(MARK)).toBe(i % 2 === 1);
    });
  });
});

describe("forTenant", () => {
  it("leaves no company behind on the connection", async () => {
    await forTenant({ orgId: a.personalOrgId, database: "HYPERDRIVE" }, (tx) => tx.query("SELECT 1"));
    const after = await asRole("stockroom_app", async (c) => (await c.query("SELECT (SELECT count(*)::int FROM orders) AS orders")).rows[0]);
    expect(after).toEqual({ orders: 0 });
  });

  it("saves nothing when a later write fails: no order without its lines, and no event", async () => {
    const count = () =>
      forTenant({ orgId: a.personalOrgId, database: "HYPERDRIVE" }, async (tx) => ({
        orders: (await tx.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [a.personalOrgId])).rows[0].n,
        // Step 15: a rolled-back order leaves no event in the outbox either.
        events: (await tx.query("SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1", [a.personalOrgId])).rows[0].n,
      }));
    const before = await count();
    const ids = await forTenant({ orgId: a.personalOrgId, database: "HYPERDRIVE" }, async (tx) => ({
      customer: (await tx.query("SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1", [a.personalOrgId])).rows[0].customer_id,
      product: (await tx.query("SELECT product_id FROM products WHERE org_id = $1 LIMIT 1", [a.personalOrgId])).rows[0].product_id,
    }));
    // The order is inserted first; the same product twice then breaks the lines' primary key.
    const broken = {
      date: "2026-12-01",
      customerId: ids.customer,
      customerName: "x",
      lines: [{ productId: ids.product, quantity: 1 }, { productId: ids.product, quantity: 2 }],
      cause: { userId: a.userId, requestId: crypto.randomUUID() },
    };
    await expect(forTenant({ orgId: a.personalOrgId, database: "HYPERDRIVE" }, (tx) => saveOrder(tx, a.personalOrgId, broken))).rejects.toMatchObject({ code: "23505" });
    expect(await count()).toEqual(before);
  });
});

describe("logs", () => {
  it("record the tool, company and error code of a failure, never a row, SQL or message", async () => {
    // A total too big for its column type: a real Postgres error in the middle of a tool call.
    await asRole("stockroom_owner", async (c) => {
      await setCompany(c, b.personalOrgId);
      await c.query("UPDATE order_items SET quantity = 100000, unit_price = 99999999 WHERE org_id = $1", [b.personalOrgId]);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reply = await callTool(tokenB, "list_orders", {});
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0].text).toMatch(/didn't answer just now/);
      expect(log.mock.calls).toHaveLength(1);
      expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({
        event: "tool_database_error", requestId: expect.any(String), tool: "list_orders", orgId: b.personalOrgId, database: "HYPERDRIVE", code: "22003",
      });
    } finally {
      log.mockRestore();
    }
  });
});
