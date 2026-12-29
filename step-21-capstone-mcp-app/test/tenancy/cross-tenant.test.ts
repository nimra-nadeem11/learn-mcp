import { beforeAll, describe, expect, it } from "vitest";
import { tenantDatabases } from "../../scripts/databases.ts";
import { seedCompany, type Profile } from "../../scripts/seed-my-company.ts";
import { forTenant, resolveRoute } from "../../src/router";
import { asRole, setCompany } from "../admin";
import { addMember, callConfirmed as callTool, connect, mcpRaw, rpc, signUp, type User } from "../helpers";

// The cross-tenant suite. Stockroom Inventory keeps every company in the same shared
// tables, so only row-level security and each query's own company filter keep them
// apart. Three companies (two distributors with the SAME sample data, so the same
// SKUs and PO numbers, and a retailer) each get a secret supplier, product and
// purchase order; then each one, signed in, reaches for another's.
//
// Destructive tools ask first; callConfirmed answers yes the way a client without
// elicitation does (test/confirm.test.ts tests the asking itself).

interface Company {
  user: User;
  orgId: string;
  token: string;
  secret: string;
  sku: string;
  poNumber: string;
}

const companies = {} as Record<"north" | "south" | "retail", Company>;

async function prepare(name: string, profile: Profile, secret: string, sku: string): Promise<Company> {
  const user = await signUp(name);
  const orgId = user.personalOrgId;
  await asRole("stockroom_owner", (c) => seedCompany(c, orgId, profile));
  const poNo = await asRole("stockroom_owner", async (c) => {
    await setCompany(c, orgId);
    const supplier = (await c.query("INSERT INTO suppliers (org_id, name, notes) VALUES ($1, $2, $2) RETURNING supplier_id", [orgId, `${secret} Supplier`])).rows[0].supplier_id;
    const product = (await c.query("INSERT INTO products (org_id, sku, name, unit_cost, reorder_point, supplier_id) VALUES ($1, $2, $3, 777, 5, $4) RETURNING product_id", [orgId, sku, `${secret} Product`, supplier])).rows[0].product_id;
    await c.query("INSERT INTO stock_movements (org_id, product_id, qty_change, reason, note, created_by) VALUES ($1, $2, 3, 'receive', $3, 'test')", [orgId, product, secret]);
    const po = (await c.query("INSERT INTO purchase_orders (org_id, po_no, supplier_id, note, created_by) VALUES ($1, 50, $2, $3, 'test') RETURNING po_id, po_no", [orgId, supplier, secret])).rows[0];
    await c.query("INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, $2, $3, 9, 777)", [orgId, po.po_id, product]);
    return po.po_no as number;
  });
  return { user, orgId, token: await connect(user), secret, sku, poNumber: `PO-${poNo}` };
}

beforeAll(async () => {
  companies.north = await prepare("North Distributor", "distributor", "Ravi Secret", "SECRET-RAVI");
  companies.south = await prepare("South Distributor", "distributor", "Indus Secret", "SECRET-INDUS");
  companies.retail = await prepare("City Retailer", "retailer", "Chenab Secret", "SECRET-CHENAB");
});

const secretsOf = (company: Company) => [company.secret, company.sku, company.orgId, company.user.email];
const expectNothingOf = (victim: Company, answer: unknown, attempt: string) => {
  for (const secret of secretsOf(victim)) expect(JSON.stringify(answer), attempt).not.toContain(secret);
};

describe("the tenant router", () => {
  it("sends every company to the one shared database, and tells the model nothing about it", async () => {
    expect(await resolveRoute(companies.north.orgId)).toEqual({ tier: "shared", database: "HYPERDRIVE" });
    const answers = [await rpc(companies.north.token, "tools/list", {}), await callTool(companies.north.token, "list_products", { limit: 1 })];
    for (const answer of answers) expect(JSON.stringify(answer)).not.toMatch(/HYPERDRIVE|\btier\b|dedicated/i);
  });

  it("only the router and the tenant module know the database", () => {
    const files = import.meta.glob("../../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(8);
    const knowing = Object.entries(files).filter(([, code]) => /HYPERDRIVE|\btier\b|from "\.\/db"/.test(code.replace(/import type .*/g, ""))).map(([file]) => file.replace("../../src/", "")).sort();
    expect(knowing).toEqual(["router.ts", "tenant.ts"]);
  });

  it("the scripts read the shared database's connection string and refuse a missing one", () => {
    const url = (host: string) => `postgresql://owner:secret@${host}/neondb`;
    expect(tenantDatabases({ DATABASE_URL: url("a.example"), OTHER: "x" }).map((d) => [d.name, d.binding])).toEqual([["shared", "HYPERDRIVE"]]);
    expect(() => tenantDatabases({ DATABASE_URL: "postgresql://replace-me" })).toThrow(/not set/);
  });
});

describe.each([
  ["north", "south"],
  ["south", "north"],
  ["retail", "north"],
] as const)("acting as %s, reaching for %s", (attacker, target) => {
  const sides = () => ({ me: companies[attacker], victim: companies[target] });

  it("every read tool answers with the caller's own data only", async () => {
    const { me, victim } = sides();
    const calls: [string, Record<string, unknown>][] = [
      ["list_products", { limit: 50 }],
      ["list_products", { lowOnly: true }],
      ["list_suppliers", {}],
      ["open_reorder_form", {}],
      ["show_inventory_dashboard", {}],
      ["list_purchase_orders", {}],
      ["get_purchase_order", { poNumber: me.poNumber }],
      ["get_company_settings", {}],
      ["get_reorder_playbook", {}],
      ["list_company_members", {}],
      ["list_my_companies", {}],
      ["get_import_status", {}],
    ];
    for (const [tool, args] of calls) {
      const { result } = await callTool(me.token, tool, args);
      expectNothingOf(victim, result, tool);
    }
    // The same questions do find the caller's own secrets, so the checks above can fail.
    expect(JSON.stringify(await callTool(me.token, "list_products", { search: "secret" }))).toContain(me.secret);
    expect(JSON.stringify(await callTool(me.token, "get_purchase_order", { poNumber: me.poNumber }))).toContain(me.secret);
  });

  it("another company's SKU, supplier or secret finds nothing, and moves nothing", async () => {
    const { me, victim } = sides();
    for (const args of [{ search: victim.secret }, { search: victim.sku }, { supplier: `${victim.secret} Supplier` }]) {
      const { result } = await callTool(me.token, "list_products", args);
      expect(result.structuredContent.matching, JSON.stringify(args)).toBe(0);
    }
    expect((await callTool(me.token, "record_stock_movement", { sku: victim.sku, kind: "sale", quantity: 1 })).result.isError).toBe(true);
    expect((await callTool(me.token, "create_purchase_order", { supplier: `${victim.secret} Supplier`, lines: [{ sku: victim.sku, quantity: 1 }] })).result.isError).toBe(true);
    expect((await callTool(me.token, "import_stock_csv", { kind: "stock_count", csv: `sku,counted\n${victim.sku},0\n` })).result.isError).toBeFalsy();
    // The victim's stock is still 3: neither the movement nor the import reached it.
    const victimStock = await callTool(victim.token, "list_products", { search: victim.sku });
    expect(victimStock.result.structuredContent.products[0].onHand).toBe(3);
  });

  it("the same PO number is the caller's own order, never the other company's", async () => {
    const { me, victim } = sides();
    // Both have a PO-50 (and a PO-1): each call reads the caller's own.
    for (const poNumber of [victim.poNumber, "PO-1"]) {
      const { result } = await callTool(me.token, "get_purchase_order", { poNumber });
      expectNothingOf(victim, result, poNumber);
    }
    // Acting on it changes only the caller's: the victim's PO-50 is left as it was.
    const before = (await callTool(victim.token, "get_purchase_order", { poNumber: victim.poNumber })).result.structuredContent;
    await callTool(me.token, "cancel_purchase_order", { poNumber: victim.poNumber, reason: "Testing" });
    expect((await callTool(victim.token, "get_purchase_order", { poNumber: victim.poNumber })).result.structuredContent).toEqual(before);
  });

  it("a page cursor naming another company's SKU still returns only the caller's products", async () => {
    const { me, victim } = sides();
    const { result } = await callTool(me.token, "list_products", { cursor: victim.sku, limit: 50 });
    expectNothingOf(victim, result, "cursor");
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
  }, 30_000);

  it("guessed resources, prompts and skills don't exist", async () => {
    const { me, victim } = sides();
    for (const uri of [`po://${victim.poNumber}`, `org:${victim.orgId}:settings`, `company://${victim.orgId}/settings`, `skill://${victim.orgId}/company-reorder-playbook/SKILL.md`]) {
      const reply = await (await mcpRaw(me.token, "resources/read", { uri }, uri)).json<{ error?: unknown; result?: unknown }>();
      expect(reply.error, uri).toBeTruthy();
      expect(reply.result, uri).toBeUndefined();
    }
    const prompt = await (await mcpRaw(me.token, "prompts/get", { name: victim.orgId }, victim.orgId)).json<{ error?: unknown }>();
    expect(prompt.error).toBeTruthy();
  });

  it("settings and a playbook another company has just saved don't show up in the caller's", async () => {
    const { me, victim } = sides();
    const mine = (await callTool(me.token, "get_company_settings", {})).result.structuredContent;
    await callTool(victim.token, "update_company_settings", { approvalThreshold: 777_001 + Object.keys(companies).indexOf(target) });
    await callTool(victim.token, "update_reorder_playbook", { reorderRules: `${victim.secret} rules` });
    expectNothingOf(victim, await callTool(me.token, "get_reorder_playbook", {}), "playbook");
    expect((await callTool(me.token, "get_company_settings", {})).result.structuredContent).toEqual(mine);
  });

  it("a query with no WHERE clause still sees only the caller's rows", async () => {
    const { me } = sides();
    for (const table of ["suppliers", "products", "stock_movements", "purchase_orders", "purchase_order_lines", "purchase_order_events", "company_settings"]) {
      const orgs = await forTenant({ orgId: me.orgId, database: "HYPERDRIVE" }, async (tx) => (await tx.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`)).rows);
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
    expectNothingOf(victim, await callTool(token, "list_products", { limit: 50 }), "after connecting again");
  });
});

describe("leaving a company", () => {
  it("a removed member loses every door, with a token that is still valid", async () => {
    const company = companies.north;
    const leaver = await signUp("Leaver");
    await addMember(leaver, company.orgId, "member");
    const token = await connect(leaver, company.orgId);
    expect((await callTool(token, "list_products", { search: company.secret })).result.structuredContent.matching).toBe(1);

    expect((await callTool(company.token, "remove_member", { email: leaver.email })).result.isError).toBeFalsy();
    for (const [method, params, mcpName] of [
      ["tools/list", {}, undefined],
      ["tools/call", { name: "list_products", arguments: {} }, "list_products"],
      ["tools/call", { name: "get_purchase_order", arguments: { poNumber: company.poNumber } }, "get_purchase_order"],
    ] as const) {
      const response = await mcpRaw(token, method, params, mcpName);
      expect(response.status, method).toBe(403);
      expect(await response.text(), method).not.toContain(company.secret);
    }
  });

  it("keeps all three companies apart when they call at the same time", async () => {
    const order = Array.from({ length: 18 }, (_, i) => Object.values(companies)[i % 3]!);
    const answers = await Promise.all(order.map((company) => callTool(company.token, "list_products", { search: "secret" })));
    answers.forEach((answer, i) => {
      expect(JSON.stringify(answer), order[i]!.secret).toContain(order[i]!.secret);
      for (const other of Object.values(companies)) if (other !== order[i]) expect(JSON.stringify(answer)).not.toContain(other.secret);
    });
  });
});
