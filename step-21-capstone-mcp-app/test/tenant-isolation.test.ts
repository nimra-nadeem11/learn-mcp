import { beforeAll, describe, expect, it, vi } from "vitest";
import { findSecurityGaps } from "../scripts/check-database.ts";
import { forTenant } from "../src/router";
import { asRole, setCompany } from "./admin";
import { MARK, PROBES, ROUTES, checkQueryAlone, checkRoute, checkTables, seedBrightline, seedPlain } from "./data-matrix";
import { addMember, callConfirmed, callTool, connect, rpc, signUp, type User } from "./helpers";

// Company A has the distributor sample data; company B, "Brightline", the same data
// with every name, SKU and note marked, so a leak shows the mark in any answer.
let a: User;
let b: User;
let tokenA = "";
let tokenB = "";

beforeAll(async () => {
  a = await signUp("Matrix A");
  b = await signUp("Matrix B");
  await asRole("stockroom_owner", (client) => seedPlain(client, a.personalOrgId));
  await asRole("stockroom_owner", (client) => seedBrightline(client, b.personalOrgId));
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
      "ALTER TABLE products ADD COLUMN extra text",
      "DROP TABLE products",
      "ALTER TABLE products DISABLE ROW LEVEL SECURITY",
      "DROP POLICY tenant_isolation ON products",
      "SELECT * FROM schema_migrations",
      "DELETE FROM stock_movements",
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
  // One entry per tool: a new tool without one fails the first test below. B's names
  // and SKUs are used as input wherever a tool takes one.
  const CALLS: Record<string, Record<string, unknown>[]> = {
    list_products: [{}, { lowOnly: true }, { search: MARK }, { supplier: `${MARK} Karachi Tea Traders` }],
    list_suppliers: [{}],
    record_stock_movement: [{ sku: "BRT-TEA-950", kind: "sale", quantity: 1 }, { sku: "TEA-475", kind: "sale", quantity: 1 }],
    open_reorder_form: [{}],
    show_inventory_dashboard: [{}],
    create_purchase_order: [{ supplier: `${MARK} Karachi Tea Traders`, lines: [{ sku: "TEA-950", quantity: 1 }] }, { supplier: "Karachi Tea Traders", lines: [{ sku: "BRT-TEA-950", quantity: 1 }] }],
    submit_purchase_order: [{ poNumber: "PO-1" }],
    approve_purchase_order: [{ poNumber: "PO-2" }],
    reject_purchase_order: [{ poNumber: "PO-2", reason: "No" }],
    receive_purchase_order: [{ poNumber: "PO-1" }],
    cancel_purchase_order: [{ poNumber: "PO-1", reason: "No" }],
    list_purchase_orders: [{}, { supplier: `${MARK} Karachi Tea Traders` }],
    get_purchase_order: [{ poNumber: "PO-1" }, { poNumber: "PO-2" }],
    import_stock_csv: [{ kind: "stock_count", csv: "sku,counted\nBRT-TEA-950,1\n" }],
    get_import_status: [{}],
    list_company_members: [{}],
    list_my_companies: [{}],
    get_company_settings: [{}],
    update_company_settings: [{ approvalWaitDays: 3 }],
    get_reorder_playbook: [{}],
    update_reorder_playbook: [{ reorderRules: "Full cartons only." }],
    invite_member: [{ email: "matrix-guest@example.com" }],
    remove_member: [{ email: "nobody@example.com" }],
  };

  it("covers every tool the server has", async () => {
    const { result } = await rpc(tokenA, "tools/list", {});
    expect(result.tools.map((t: { name: string }) => t.name).sort()).toEqual(Object.keys(CALLS).sort());
  });

  it("never shows company A anything of company B's", async () => {
    for (const [tool, calls] of Object.entries(CALLS)) {
      for (const args of calls) {
        // B's names and SKUs are typed in here, and an error may repeat what was typed;
        // anything else of B's must never appear.
        let answer = JSON.stringify((await callConfirmed(tokenA, tool, args)).result);
        for (const typed of JSON.stringify(args).match(/(Brightline|BRT-)[^"\\]*/g) ?? []) answer = answer.split(typed).join("?");
        expect(answer, `${tool} ${JSON.stringify(args)}`).not.toContain(MARK);
        expect(answer, `${tool} ${JSON.stringify(args)}`).not.toContain("BRT-");
      }
    }
  }, 30_000);

  it("gives another company's supplier and SKU the same answer as names that exist nowhere", async () => {
    const draft = async (supplier: string, sku: string) =>
      (await callTool(tokenA, "create_purchase_order", { supplier, lines: [{ sku, quantity: 1 }] })).result.content[0].text as string;
    const theirs = `${MARK} Karachi Tea Traders`;
    expect((await draft(theirs, "TEA-950")).replace(theirs, "?")).toBe((await draft("Nowhere Xyz", "TEA-950")).replace("Nowhere Xyz", "?"));
    expect((await draft("Karachi Tea Traders", "BRT-TEA-950")).replace("BRT-TEA-950", "?")).toBe((await draft("Karachi Tea Traders", "NOWHERE-1")).replace("NOWHERE-1", "?"));
    const colleague = await signUp("Matrix A Colleague");
    await addMember(colleague, a.personalOrgId, "member");
    const token = await connect(colleague, a.personalOrgId);
    const move = async (sku: string) => (await callTool(token, "record_stock_movement", { sku, kind: "sale", quantity: 1 })).result.content[0].text as string;
    expect((await move("BRT-OIL-5L")).replace("BRT-OIL-5L", "?")).toBe((await move("NOWHERE-2")).replace("NOWHERE-2", "?"));
  });

  it("keeps the answers apart when both companies call at the same time", async () => {
    const calls = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? tokenA : tokenB)).map((token) => callTool(token, "list_products", { limit: 3 }));
    const answers = await Promise.all(calls);
    answers.forEach((answer, i) => {
      expect(answer.result.isError, JSON.stringify(answer.result.content)).toBeFalsy();
      const names = answer.result.structuredContent.products.map((p: { name: string }) => p.name) as string[];
      expect(names.length).toBe(3);
      for (const name of names) expect(name.includes(MARK)).toBe(i % 2 === 1);
    });
  });
});

describe("forTenant", () => {
  it("leaves no company behind on the connection", async () => {
    await forTenant({ orgId: a.personalOrgId, database: "HYPERDRIVE" }, (tx) => tx.query("SELECT 1"));
    const after = await asRole("stockroom_app", async (c) => (await c.query("SELECT (SELECT count(*)::int FROM products) AS products")).rows[0]);
    expect(after).toEqual({ products: 0 });
  });

  it("saves nothing when a later write fails: no purchase order without its lines", async () => {
    const count = () =>
      forTenant({ orgId: a.personalOrgId, database: "HYPERDRIVE" }, async (tx) => (await tx.query("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1", [a.personalOrgId])).rows[0].n);
    const before = await count();
    // The order is inserted first; the same product twice then breaks the lines' primary key.
    const broken = forTenant({ orgId: a.personalOrgId, database: "HYPERDRIVE" }, async (tx) => {
      const ids = (await tx.query("SELECT p.product_id, p.supplier_id FROM products p WHERE org_id = $1 AND sku = 'TEA-950'", [a.personalOrgId])).rows[0];
      const po = (await tx.query("INSERT INTO purchase_orders (org_id, po_no, supplier_id, created_by) VALUES ($1, 900, $2, 'x') RETURNING po_id", [a.personalOrgId, ids.supplier_id])).rows[0].po_id;
      for (let i = 0; i < 2; i++) await tx.query("INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, $2, $3, 1, 1)", [a.personalOrgId, po, ids.product_id]);
    });
    await expect(broken).rejects.toMatchObject({ code: "23505" });
    expect(await count()).toEqual(before);
  });
});

describe("logs", () => {
  it("record the tool, company and error code of a failure, never a row, SQL or message", async () => {
    // Stock on hand past an int's range, so the ledger's sum(...)::int overflows: a real
    // Postgres error (22003) in the middle of a tool call. Company B only.
    await asRole("stockroom_owner", async (c) => {
      await setCompany(c, b.personalOrgId);
      await c.query(
        "INSERT INTO stock_movements (org_id, product_id, qty_change, reason, created_by) SELECT org_id, product_id, 1000000, 'adjust', 'test' FROM products, generate_series(1, 2200) WHERE org_id = $1 AND sku = 'BRT-TEA-950'",
        [b.personalOrgId],
      );
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reply = await callTool(tokenB, "list_products", {});
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0].text).toMatch(/didn't answer just now/);
      expect(log.mock.calls).toHaveLength(1);
      expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({
        event: "tool_database_error", requestId: expect.any(String), tool: "list_products", orgId: b.personalOrgId, database: "HYPERDRIVE", code: "22003",
      });
    } finally {
      log.mockRestore();
    }
  });
});
