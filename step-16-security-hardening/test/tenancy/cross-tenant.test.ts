import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { findSecurityGaps } from "../../scripts/check-database.ts";
import { tenantDatabases } from "../../scripts/databases.ts";
import { fillDedicated, routeToDedicated } from "../../scripts/provision-dedicated.ts";
import { seedCompany } from "../../scripts/seed-my-company.ts";
import { forTenant, resolveRoute } from "../../src/router";
import { testEmbed, toSqlVector } from "../../src/embedding";
import { replaceDocument, splitIntoPassages } from "../../src/policies";
import { asRole, setCompany } from "../admin";
import { addMember, callConfirmed as callTool, connect, mcpRaw, rpc, signUp, type User } from "../helpers";
// Step 16: destructive tools ask first; callConfirmed answers yes the way a client
// without elicitation does (test/confirm.test.ts tests the asking itself).

// One company on the shared tier and one with its own database, set up with the
// same functions the operator's script uses.
let shared: User;
let dedicated: User;
let sharedToken = "";
let dedicatedToken = "";

const ordersIn = (database: "shared" | "dedicated", orgId: string) =>
  asRole("postgres", async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n, { database });

beforeAll(async () => {
  shared = await signUp("Small Distributor");
  dedicated = await signUp("Large Retailer");
  await asRole("stockroom_owner", (c) => seedCompany(c, shared.personalOrgId));
  await asRole("stockroom_owner", (c) => fillDedicated(c, dedicated.personalOrgId), { database: "dedicated" });
  await asRole("stockroom_owner", (c) => routeToDedicated(c, dedicated.personalOrgId, "HYPERDRIVE_DEDICATED_1"));
  sharedToken = await connect(shared);
  dedicatedToken = await connect(dedicated);
});

describe("the tenant router", () => {
  it("sends a company with no row to the shared database, and an enterprise one to its own", async () => {
    expect(await resolveRoute(shared.personalOrgId)).toEqual({ tier: "shared", database: "HYPERDRIVE" });
    expect(await resolveRoute(dedicated.personalOrgId)).toEqual({ tier: "enterprise", database: "HYPERDRIVE_DEDICATED_1" });
  });

  it("gives both companies working tools, each from its own database", async () => {
    for (const token of [sharedToken, dedicatedToken]) {
      expect((await callTool(token, "list_orders", {})).result.structuredContent.matchingOrders).toBe(158);
    }
    expect(await ordersIn("shared", dedicated.personalOrgId)).toBe(0);
    expect(await ordersIn("dedicated", shared.personalOrgId)).toBe(0);
  });

  it("writes an enterprise order only to the enterprise database", async () => {
    const reply = await callTool(dedicatedToken, "create_order", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 1 }] });
    expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
    expect(await ordersIn("dedicated", dedicated.personalOrgId)).toBe(159);
    expect(await ordersIn("shared", dedicated.personalOrgId)).toBe(0);
    expect((await callTool(sharedToken, "list_orders", {})).result.structuredContent.matchingOrders).toBe(158);
  });

  it("finds nothing if a company is sent to the wrong database", async () => {
    const count = (orgId: string, database: "HYPERDRIVE" | "HYPERDRIVE_DEDICATED_1") =>
      forTenant({ orgId, database }, async (tx) => (await tx.query("SELECT count(*)::int AS n FROM orders")).rows[0].n);
    expect(await count(shared.personalOrgId, "HYPERDRIVE_DEDICATED_1")).toBe(0);
    expect(await count(dedicated.personalOrgId, "HYPERDRIVE")).toBe(0);
  });

  it("refuses, and never falls back to the shared database, when the binding doesn't exist", async () => {
    const lost = await signUp("Lost Company");
    const token = await connect(lost);
    await asRole("stockroom_owner", async (c) => {
      await setCompany(c, lost.personalOrgId);
      await c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_NOWHERE')", [lost.personalOrgId]);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await mcpRaw(token, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
      expect(response.status).toBe(503);
      expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ event: "tenant_route_error", orgId: lost.personalOrgId, code: "unknown_database" });
    } finally {
      log.mockRestore();
    }
  });

  it("tells the model nothing about tiers or databases", async () => {
    const answers = [await rpc(dedicatedToken, "tools/list", {}), await callTool(dedicatedToken, "list_orders", { limit: 1 }), await callTool(dedicatedToken, "describe_schema", {})];
    for (const answer of answers) expect(JSON.stringify(answer)).not.toMatch(/HYPERDRIVE|enterprise|dedicated/i);
  });
});

describe("the tenants table", () => {
  it("can be read by the connector, only for its own company, and never changed", async () => {
    await asRole(
      "stockroom_app",
      async (c) => {
        await setCompany(c, shared.personalOrgId);
        expect((await c.query("SELECT org_id FROM tenants")).rows).toEqual([]);
        await setCompany(c, dedicated.personalOrgId);
        expect((await c.query("SELECT org_id FROM tenants")).rows).toEqual([{ org_id: dedicated.personalOrgId }]);
      },
      { keep: false },
    );
    for (const sql of [
      "INSERT INTO tenants (org_id) VALUES ($1)",
      "UPDATE tenants SET tier = 'shared', database_binding = 'HYPERDRIVE' WHERE org_id = $1",
      "DELETE FROM tenants WHERE org_id = $1",
    ]) {
      const attempt = asRole("stockroom_app", async (c) => (await setCompany(c, dedicated.personalOrgId), c.query(sql, [dedicated.personalOrgId])), { keep: false });
      await expect(attempt, sql).rejects.toMatchObject({ code: "42501" });
    }
  });

  it.each([
    ["an enterprise company on the shared database", "enterprise", "HYPERDRIVE"],
    ["a shared company on a dedicated database", "shared", "HYPERDRIVE_DEDICATED_2"],
    ["a name that isn't a Hyperdrive binding", "enterprise", "DB"],
  ])("refuses %s", async (_name, tier, binding) => {
    const attempt = asRole("stockroom_owner", async (c) => (await setCompany(c, "org_bad_route"), c.query("INSERT INTO tenants VALUES ('org_bad_route', $1, $2)", [tier, binding])), { keep: false });
    await expect(attempt).rejects.toMatchObject({ code: "23514" });
  });

  it("never gives one dedicated database to two companies", async () => {
    await expect(asRole("stockroom_owner", (c) => routeToDedicated(c, "org_second_retailer", "HYPERDRIVE_DEDICATED_1"), { keep: false })).rejects.toMatchObject({ code: "23505" });
  });

  it("doesn't move a company whose rows would be left behind", async () => {
    await expect(asRole("stockroom_owner", (c) => routeToDedicated(c, shared.personalOrgId, "HYPERDRIVE_DEDICATED_1"), { keep: false })).rejects.toThrow(/Move that data first/);
  });
});

describe("the dedicated database", () => {
  it("has the same migrations and the same protection as the shared one", async () => {
    const migrations = (database: "shared" | "dedicated") => asRole("postgres", async (c) => (await c.query("SELECT filename, checksum FROM schema_migrations ORDER BY filename")).rows, { database });
    expect(await migrations("dedicated")).toEqual(await migrations("shared"));
    expect(await asRole("postgres", findSecurityGaps, { database: "dedicated" })).toEqual([]);
  });

  it("holds no other company, not even the demo one", async () => {
    const orgs = await asRole("postgres", async (c) => (await c.query("SELECT org_id FROM orders UNION SELECT org_id FROM staging.flat_sales UNION SELECT org_id FROM staging.sales_1nf")).rows, { database: "dedicated" });
    expect(orgs).toEqual([{ org_id: dedicated.personalOrgId }]);
  });
});

describe("no tool code knows the tier", () => {
  it("only the router and the tenant module mention a tier or a binding", () => {
    const files = import.meta.glob("../../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(8);
    const knowing = Object.entries(files).filter(([, code]) => /HYPERDRIVE|\btier\b|from "\.\/db"/.test(code.replace(/import type .*/g, ""))).map(([file]) => file.replace("../../src/", "")).sort();
    expect(knowing).toEqual(["router.ts", "tenant.ts"]);
  });
});

describe("the scripts' list of tenant databases", () => {
  const url = (host: string) => `postgresql://owner:secret@${host}/neondb`;

  it("puts the shared one first and matches each to its binding", () => {
    const list = tenantDatabases({ DATABASE_URL_DEDICATED_1: url("b.example"), DATABASE_URL: url("a.example"), OTHER: "x" });
    expect(list.map((d) => [d.name, d.binding, d.host])).toEqual([["shared", "HYPERDRIVE", "a.example/neondb"], ["dedicated-1", "HYPERDRIVE_DEDICATED_1", "b.example/neondb"]]);
  });

  it("refuses a missing shared database, or the same database twice", () => {
    expect(() => tenantDatabases({ DATABASE_URL: "postgresql://replace-me" })).toThrow(/not set/);
    expect(() => tenantDatabases({ DATABASE_URL: url("a.example"), DATABASE_URL_DEDICATED_1: url("a.example") })).toThrow(/same database/);
  });
});

// ------------------------------------------------------------------- the attacks
//
// Each test below acts as one company and tries to reach another one's data. It
// passes only if the attempt fails. Every company gets one secret customer with one
// order, so a leak shows up as a name that should never be in the answer.

interface Company {
  user: User;
  orgId: string;
  token: string;
  secret: string;
  orderNo: string;
  orderId: number;
}

describe("acting as one company, reaching for another", () => {
  const companies = {} as Record<"shared" | "dedicated" | "neighbour", Company>;

  async function prepare(user: User, token: string, secret: string, orderNo: string, database: "shared" | "dedicated"): Promise<Company> {
    const orgId = user.personalOrgId;
    const orderId = await asRole(
      "stockroom_owner",
      async (c) => {
        await setCompany(c, orgId);
        const customer = (await c.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, 'secret@example.com', $2) RETURNING customer_id", [orgId, secret])).rows[0].customer_id;
        const product = (await c.query("SELECT product_id FROM products WHERE org_id = $1 LIMIT 1", [orgId])).rows[0].product_id;
        const order = (await c.query("INSERT INTO orders (org_id, order_no, order_date, customer_id) VALUES ($1, $2, '2026-12-01', $3) RETURNING order_id", [orgId, orderNo, customer])).rows[0].order_id;
        await c.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 9000, 99999)", [orgId, order, product]);
        // A secret policy rule and a secret product description, embedded like real ones.
        const passages = splitIntoPassages(`# ${secret} terms\n1. ${secret} may give 60% off cold storage boxes.`);
        await replaceDocument(c, orgId, { documentId: "secret-terms", title: `${secret} terms`, updatedBy: "test" }, passages, await testEmbed(passages.map((p) => p.content)));
        const [v] = await testEmbed([`${secret} cold storage box`]);
        await c.query("UPDATE products SET description = $3, description_embedding = $4::vector WHERE org_id = $1 AND product_id = $2", [orgId, product, `${secret} cold storage box`, toSqlVector(v!)]);
        return order as number;
      },
      { database },
    );
    return { user, orgId, token, secret, orderNo, orderId };
  }

  beforeAll(async () => {
    // A third company on the shared tier: its rows sit in the SAME tables as the first
    // one's, so only row-level security and the company filter keep the two apart.
    const neighbour = await signUp("Shared Neighbour");
    await asRole("stockroom_owner", (c) => seedCompany(c, neighbour.personalOrgId));
    companies.shared = await prepare(shared, sharedToken, "Ravi Secret Shop", "SO-7001", "shared");
    companies.dedicated = await prepare(dedicated, dedicatedToken, "Indus Secret Shop", "SO-7002", "dedicated");
    companies.neighbour = await prepare(neighbour, await connect(neighbour), "Chenab Secret Shop", "SO-7003", "shared");
  });

  const secretsOf = (company: Company) => [company.secret, company.orderNo, company.orgId, company.user.email];
  const expectNothingOf = (victim: Company, answer: unknown, attempt: string) => {
    for (const secret of secretsOf(victim)) expect(JSON.stringify(answer), attempt).not.toContain(secret);
  };

  describe.each([
    ["shared", "dedicated"],
    ["dedicated", "shared"],
    ["shared", "neighbour"],
  ] as const)("%s -> %s", (attacker, target) => {
    const sides = () => ({ me: companies[attacker], victim: companies[target] });

    it("every tool answers with the caller's own data only", async () => {
      const { me, victim } = sides();
      const calls: [string, Record<string, unknown>][] = [
        ["describe_schema", {}],
        ["answer_business_question", { question: "repeat_customers" }],
        ["answer_business_question", { question: "revenue_by_city" }],
        ["compare_designs", { question: "customer_cities" }],
        ["list_orders", { from: "2026-12-01", to: "2026-12-01" }],
        ["get_sales_summary", { groupBy: "customer" }],
        ["get_company_settings", {}],
        ["list_company_members", {}],
        ["list_my_companies", {}],
        ["search_sales_policy", { question: "Who may give 60% off cold storage boxes?" }],
        ["find_products", { request: "cold storage box", limit: 10 }],
      ];
      for (const [tool, args] of calls) {
        const { result } = await callTool(me.token, tool, args);
        expect(result.isError, `${tool}: ${JSON.stringify(result.content)}`).toBeFalsy();
        expectNothingOf(victim, result, tool);
      }
      // The same question does find the caller's own secret, so the check above can fail.
      expect(JSON.stringify(await callTool(me.token, "get_sales_summary", { groupBy: "customer", limit: 5 }))).toContain(me.secret);
    });

    it("a search never returns another company's passage or product, even asked in its exact words", async () => {
      const { me, victim } = sides();
      for (const question of [`${victim.secret} may give 60% off cold storage boxes.`, `What may ${victim.secret} give?`]) {
        const { result } = await callTool(me.token, "search_sales_policy", { question });
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
        expectNothingOf(victim, result, question);
        for (const p of result.structuredContent.passages) expect(p.text).not.toContain(victim.secret);
      }
      expectNothingOf(victim, await callTool(me.token, "find_products", { request: `${victim.secret} cold storage box`, limit: 10 }), "find_products");
      // The same search as the victim does find the victim's rule, so the checks above can fail.
      expect(JSON.stringify(await callTool(victim.token, "search_sales_policy", { question: `${victim.secret} may give 60% off cold storage boxes.` }))).toContain(victim.secret);
    });

    it("an admin's new document goes only into the admin's own company", async () => {
      const { me, victim } = sides();
      const text = `1. ${me.secret} staff may take 30% off cold storage boxes.`;
      expect((await callTool(me.token, "add_policy_document", { documentId: "secret-terms", title: "Secret terms", text })).result.isError).toBeFalsy();
      expect(JSON.stringify(await callTool(victim.token, "search_sales_policy", { question: text }))).not.toContain(me.secret);
      expect(JSON.stringify(await callTool(victim.token, "search_sales_policy", { question: `${victim.secret} may give 60% off cold storage boxes.` }))).toContain(victim.secret);
    });

    it("a guessed order number or customer finds nothing", async () => {
      const { me, victim } = sides();
      for (const args of [{ customer: victim.secret }, { customer: victim.orderNo }, { product: victim.orderNo }]) {
        const { result } = await callTool(me.token, "list_orders", args);
        expect(result.structuredContent.matchingOrders, JSON.stringify(args)).toBe(0);
        expect(result.structuredContent.orders).toEqual([]);
      }
      const order = await callTool(me.token, "create_order", { customer: victim.secret, items: [{ product: "Black Tea 950g", quantity: 1 }] });
      expect(order.result.isError).toBe(true);
    });

    it("a page cursor forged from another company's order ID still returns only the caller's orders", async () => {
      const { me, victim } = sides();
      for (const id of [victim.orderId, victim.orderId + 1]) {
        const { result } = await callTool(me.token, "list_orders", { cursor: btoa(`2026-12-01|${id}`), limit: 20 });
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
        expectNothingOf(victim, result, `cursor ${id}`);
      }
    });

    it("no tool accepts another company's ID, under any likely name", async () => {
      const { me, victim } = sides();
      const { result } = await rpc(me.token, "tools/list", {});
      for (const { name } of result.tools as { name: string }[]) {
        for (const key of ["org_id", "orgId", "company", "organizationId"]) {
          const reply = await callTool(me.token, name, { [key]: victim.orgId });
          expect(reply.error ?? reply.result.isError, `${name} ${key}`).toBeTruthy();
        }
      }
      // Four calls per tool, and step 14 brought the server to 31 tools: more than
      // the default 5 seconds on the dedicated side.
    }, 30_000);

    it("guessed resources and prompts don't exist", async () => {
      const { me, victim } = sides();
      for (const uri of [`orders://${victim.orderNo}`, `notes://${victim.orgId}/1`, `org:${victim.orgId}:settings`, `company://${victim.orgId}/settings`]) {
        const reply = await (await mcpRaw(me.token, "resources/read", { uri }, uri)).json<{ error?: unknown; result?: unknown }>();
        expect(reply.error, uri).toBeTruthy();
        expect(reply.result, uri).toBeUndefined();
      }
      const prompt = await (await mcpRaw(me.token, "prompts/get", { name: victim.orgId }, victim.orgId)).json<{ error?: unknown }>();
      expect(prompt.error).toBeTruthy();
    });

    it("another company's KV entry is never read or cleared", async () => {
      const { me, victim } = sides();
      const key = `org:${victim.orgId}:settings`;
      const theirs = JSON.stringify({ currency: "XTS", fiscalYearStartMonth: 3, salesThreshold: 777 });
      await env.SETTINGS_CACHE.put(key, theirs);
      expect(JSON.stringify(await callTool(me.token, "get_company_settings", {}))).not.toMatch(/XTS|777/);
      expect((await callTool(me.token, "update_company_settings", { currency: "USD" })).result.isError).toBeFalsy();
      expect(await env.SETTINGS_CACHE.get(key)).toBe(theirs);
      await env.SETTINGS_CACHE.delete(key);
      expect((await callTool(victim.token, "get_company_settings", {})).result.structuredContent.currency).not.toBe("XTS");
    });

    it("settings another company has just saved and read don't show up in the caller's", async () => {
      const { me, victim } = sides();
      await callTool(victim.token, "update_company_settings", { salesThreshold: 777_001 });
      await callTool(victim.token, "get_company_settings", {}); // leaves the copy in KV
      const mine = (await callTool(me.token, "get_company_settings", {})).result.structuredContent;
      expect(mine.salesThreshold).not.toBe(777_001);
      await callTool(victim.token, "update_company_settings", { salesThreshold: null });
    });

    it("a query with no WHERE clause still sees only the caller's rows", async () => {
      const { me } = sides();
      const route = { orgId: me.orgId, database: (attacker === "dedicated" ? "HYPERDRIVE_DEDICATED_1" : "HYPERDRIVE") as "HYPERDRIVE" };
      for (const table of ["customers", "categories", "products", "orders", "order_items", "staging.flat_sales", "company_settings", "policy_documents", "policy_passages"]) {
        const orgs = await forTenant(route, async (tx) => (await tx.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`)).rows);
        expect(orgs, table).toEqual([{ org_id: me.orgId }]);
      }
    });

    it("the user can't switch to, or connect as, a company they don't belong to", async () => {
      const { me, victim } = sides();
      const active = await me.user.browser.fetch("/api/auth/organization/set-active", { method: "POST", json: { organizationId: victim.orgId } });
      expect(active.status).toBe(403);
      // A new connection lands in their own company, whatever they asked for.
      const token = await connect(me.user, victim.orgId);
      expect((await callTool(token, "list_my_companies", {})).result.structuredContent.companies).toEqual([expect.objectContaining({ current: true })]);
      expectNothingOf(victim, await callTool(token, "list_orders", { limit: 20 }), "after connecting again");
    });
  });

  it.each(["shared", "dedicated"] as const)("%s: a removed member loses every door, with a token that is still valid", async (name) => {
    const company = companies[name];
    const leaver = await signUp("Leaver");
    await addMember(leaver, company.orgId, "member");
    const token = await connect(leaver, company.orgId);
    expect((await callTool(token, "list_orders", { customer: company.secret })).result.structuredContent.matchingOrders).toBe(1);

    expect((await callTool(company.token, "remove_member", { email: leaver.email })).result.isError).toBeFalsy();
    for (const [method, params, mcpName] of [
      ["tools/list", {}, undefined],
      ["tools/call", { name: "list_orders", arguments: {} }, "list_orders"],
      ["tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings"],
    ] as const) {
      const response = await mcpRaw(token, method, params, mcpName);
      expect(response.status, method).toBe(403);
      expectNothingOf({ ...company, orgId: company.secret }, await response.text(), method);
    }
    const active = await leaver.browser.fetch("/api/auth/organization/set-active", { method: "POST", json: { organizationId: company.orgId } });
    expect(active.status).toBe(403);
  });

  it("keeps both tiers apart when they call at the same time", async () => {
    const order = Array.from({ length: 18 }, (_, i) => Object.values(companies)[i % 3]!);
    const answers = await Promise.all(order.map((company) => callTool(company.token, "list_orders", { from: "2026-12-01", to: "2026-12-01" })));
    answers.forEach((answer, i) => {
      expect(JSON.stringify(answer), order[i]!.secret).toContain(order[i]!.secret);
      for (const other of Object.values(companies)) if (other !== order[i]) expect(JSON.stringify(answer)).not.toContain(other.secret);
    });
  });
});
