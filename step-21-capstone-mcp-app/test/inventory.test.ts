import { beforeAll, describe, expect, it } from "vitest";
import { COMPANIES } from "../scripts/seed-my-company.ts";
import { addMember, connect, signUp } from "./helpers";
import { fails, ok, onHand, seededManager, type Seeded } from "./seed";

// The core inventory tools against the distributor sample data. The expected figures
// are worked out here from the seed's own tables (opening stock, sales, receipts), not
// from the server's SQL, so a wrong query can't agree with itself.

const DIST = COMPANIES.distributor;
/** On hand per SKU from the seed: opening - sold + every received purchase order line. */
const expectedOnHand = new Map(
  DIST.products.map((p) => {
    const received = DIST.pos.filter((o) => o.status === "received").flatMap((o) => o.lines).filter((l) => l.sku === p.sku).reduce((s, l) => s + l.quantity, 0);
    return [p.sku, p.opening - p.sold + received];
  }),
);
const onOrder = (sku: string) => DIST.pos.filter((o) => o.status === "sent").flatMap((o) => o.lines).filter((l) => l.sku === sku).reduce((s, l) => s + l.quantity, 0);
const lowSkus = DIST.products.filter((p) => expectedOnHand.get(p.sku)! <= p.reorderPoint).map((p) => p.sku).sort();

let a: Seeded;
beforeAll(async () => {
  a = await seededManager("Inventory Manager");
});

describe("list_products", () => {
  it("lists every product with on hand and on order from the ledger", async () => {
    const page = await ok(a.token, "list_products", { limit: 50 });
    expect(page.matching).toBe(DIST.products.length);
    expect(page.lowStockMatching).toBe(lowSkus.length);
    expect(page.nextCursor).toBeNull();
    for (const p of page.products) {
      expect(p.onHand, p.sku).toBe(expectedOnHand.get(p.sku));
      expect(p.onOrder, p.sku).toBe(onOrder(p.sku));
    }
  });

  it("filters to low stock, by text and by supplier, and pages by SKU", async () => {
    expect((await ok(a.token, "list_products", { lowOnly: true })).products.map((p: { sku: string }) => p.sku)).toEqual(lowSkus);
    expect((await ok(a.token, "list_products", { search: "rice" })).matching).toBe(2);
    expect((await ok(a.token, "list_products", { supplier: "karachi tea traders" })).matching).toBe(3);
    const first = await ok(a.token, "list_products", { limit: 4 });
    const second = await ok(a.token, "list_products", { limit: 4, cursor: first.nextCursor });
    expect(first.products).toHaveLength(4);
    expect(second.products[0].sku > first.products[3].sku).toBe(true);
  });
});

describe("record_stock_movement", () => {
  it("records a sale, a receipt, an adjustment and a count, each against the ledger", async () => {
    const start = await onHand(a.orgId, "OIL-5L");
    expect(await ok(a.token, "record_stock_movement", { sku: "oil-5l", kind: "sale", quantity: 5 })).toMatchObject({ change: -5, onHandBefore: start, onHandAfter: start - 5 });
    expect(await ok(a.token, "record_stock_movement", { sku: "OIL-5L", kind: "receive", quantity: 10 })).toMatchObject({ change: 10, onHandAfter: start + 5 });
    expect(await ok(a.token, "record_stock_movement", { sku: "OIL-5L", kind: "adjust", quantity: -2, note: "two cartons water-damaged" })).toMatchObject({ onHandAfter: start + 3 });
    expect(await ok(a.token, "record_stock_movement", { sku: "OIL-5L", kind: "count", quantity: 60 })).toMatchObject({ change: 60 - (start + 3), onHandAfter: 60 });
    expect(await ok(a.token, "record_stock_movement", { sku: "OIL-5L", kind: "count", quantity: 60 })).toMatchObject({ change: 0, onHandAfter: 60 });
    expect(await onHand(a.orgId, "OIL-5L")).toBe(60);
  });

  it("says when a product becomes low", async () => {
    const sku = "SALT-800";
    const point = DIST.products.find((p) => p.sku === sku)!.reorderPoint;
    const now = await onHand(a.orgId, sku);
    const result = await ok(a.token, "record_stock_movement", { sku, kind: "sale", quantity: now - point });
    expect(result).toMatchObject({ onHandAfter: point, low: true });
  });

  it("refuses stock below zero, a zero adjustment, a negative sale and an unknown SKU, changing nothing", async () => {
    const before = await onHand(a.orgId, "TEA-GRN");
    expect(await fails(a.token, "record_stock_movement", { sku: "TEA-GRN", kind: "sale", quantity: before + 1 })).toContain("can't go down");
    expect(await fails(a.token, "record_stock_movement", { sku: "TEA-GRN", kind: "adjust", quantity: 0 })).toContain("can't be 0");
    expect(await fails(a.token, "record_stock_movement", { sku: "TEA-GRN", kind: "sale", quantity: -3 })).toContain("1 or more");
    expect(await fails(a.token, "record_stock_movement", { sku: "NOPE-99", kind: "sale", quantity: 1 })).toContain("No product with SKU NOPE-99");
    expect(await onHand(a.orgId, "TEA-GRN")).toBe(before);
  });

  it("lets staff record movements too", async () => {
    const staff = await signUp("Inventory Staff");
    await addMember(staff, a.orgId, "member");
    const token = await connect(staff, a.orgId);
    expect((await ok(token, "record_stock_movement", { sku: "TEA-475", kind: "sale", quantity: 1 })).change).toBe(-1);
  });

  it("never loses a movement when two clerks record at the same moment", async () => {
    const before = await onHand(a.orgId, "RICE-SEL");
    await Promise.all(Array.from({ length: 8 }, () => ok(a.token, "record_stock_movement", { sku: "RICE-SEL", kind: "sale", quantity: 1 })));
    expect(await onHand(a.orgId, "RICE-SEL")).toBe(before - 8);
  });
});

describe("list_suppliers, open_reorder_form and show_inventory_dashboard", () => {
  let b: Seeded;
  beforeAll(async () => {
    b = await seededManager("Reorder Manager");
  });

  it("lists suppliers with their low products", async () => {
    const { suppliers } = await ok(b.token, "list_suppliers");
    expect(suppliers.map((s: { name: string }) => s.name)).toEqual(DIST.suppliers.map((s) => s.name).sort());
    const lowBySupplier = (name: string) => DIST.products.filter((p) => DIST.suppliers[p.supplier]!.name === name && lowSkus.includes(p.sku)).length;
    for (const s of suppliers) expect(s.lowStockProducts, s.name).toBe(lowBySupplier(s.name));
  });

  it("suggests every low product not covered by open orders, grouped by supplier", async () => {
    const form = await ok(b.token, "open_reorder_form");
    const suggested = form.suppliers.flatMap((s: { items: { sku: string }[] }) => s.items.map((i) => i.sku)).sort();
    const covered = lowSkus.filter((sku) => expectedOnHand.get(sku)! + onOrder(sku) > DIST.products.find((p) => p.sku === sku)!.reorderPoint);
    expect(suggested).toEqual(lowSkus.filter((s) => !covered.includes(s)));
    expect(form.coveredByOpenOrders.sort()).toEqual(covered);
    for (const s of form.suppliers) for (const i of s.items) expect(i.suggestedQty).toBe(DIST.products.find((p) => p.sku === i.sku)!.reorderQty);
  });

  it("shows the KPIs worked out from the seed", async () => {
    const d = await ok(b.token, "show_inventory_dashboard");
    const value = DIST.products.reduce((sum, p) => sum + expectedOnHand.get(p.sku)! * p.unitCost, 0);
    expect(d.kpis).toMatchObject({ activeProducts: DIST.products.length, lowStockProducts: lowSkus.length, stockValuePkr: value, openOrders: 1, waitingForApproval: 0 });
    expect(d.lowStock.map((p: { sku: string }) => p.sku).sort()).toEqual(lowSkus);
    expect(d.approvalThresholdPkr).toBe(DIST.settings.approvalThreshold);
  });
});
