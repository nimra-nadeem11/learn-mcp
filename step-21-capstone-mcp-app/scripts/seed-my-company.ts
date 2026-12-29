// Gives a company Stockroom Inventory's sample data: suppliers, products, a stock
// history and a few purchase orders. Two profiles, one per sample company:
//
//   npm run db:seed -- <org-id> distributor      -> the dev branch (.env.step-21-dev)
//   npm run db:seed:production -- <org-id> retailer  -> production (.env.step-21)
//   npm run db:seed:staging -- <org-id> distributor  -> staging (.env.step-21-staging)
//
// It runs as the branch OWNER, with the company set for row-level security, so every
// row it writes carries that company and nobody else's. It writes nothing if the
// company already has products, so running it twice is safe. The figures are fixed
// (no random values, no "today"), so the oracle in verification/oracle.md can be
// worked out by hand from the tables below.

import pg from "pg";
import { tenantDatabases } from "./databases.ts";

type SqlClient = Pick<pg.Client, "query">;

export type Profile = "distributor" | "retailer";
export const PROFILES: readonly Profile[] = ["distributor", "retailer"];

// Better Auth organization IDs are letters, digits, - and _; refuse anything else
// before it gets near a query (it is passed as a parameter anyway).
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The user ID the sample history is recorded under. No such person can sign in. */
export const SEED_ACTOR = "seed";

export async function actAs(client: SqlClient, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

interface SeedSupplier {
  name: string;
  email: string;
  phone: string;
  leadTimeDays: number;
  paymentTerms: string;
  notes: string;
}
interface SeedProduct {
  sku: string;
  name: string;
  unit: string;
  unitCost: number;
  reorderPoint: number;
  reorderQty: number;
  /** Index into the profile's suppliers. */
  supplier: number;
  /** Received on 1 November 2026 (opening stock), before any sale. */
  opening: number;
  /** Sold between 2 and 20 December 2026. */
  sold: number;
}
interface SeedPo {
  supplier: number;
  status: "draft" | "sent" | "received";
  lines: { sku: string; quantity: number }[];
  createdAt: string;
  sentAt?: string;
  receivedAt?: string;
  note: string;
}
interface SeedCompany {
  settings: { approvalThreshold: number; approvalWaitDays: number; deliveryGraceDays: number };
  playbook?: { reorderRules: string; approvers: string; reviewSteps: string[] };
  suppliers: SeedSupplier[];
  products: SeedProduct[];
  pos: SeedPo[];
}

// Company A: a wholesale distributor of groceries, selling by the carton and bag.
const DISTRIBUTOR: SeedCompany = {
  settings: { approvalThreshold: 100_000, approvalWaitDays: 3, deliveryGraceDays: 2 },
  playbook: {
    reorderRules:
      "Keep at least three weeks of tea and rice before Ramadan (expected around 18 February 2027).\nOrder spices in full cartons only.\nNever order more than two months of any product at once.",
    approvers: "Orders of 100,000 PKR or more: the owner approves. Smaller orders are approved automatically.",
    reviewSteps: ["Open the inventory dashboard", "List the low-stock products", "Group them by supplier", "Propose one draft purchase order per supplier", "The owner checks and approves the big ones"],
  },
  suppliers: [
    { name: "Karachi Tea Traders", email: "orders@karachitea.example", phone: "021-3456-7801", leadTimeDays: 5, paymentTerms: "30 days credit", notes: "Delivers Monday to Thursday." },
    { name: "Punjab Rice Mills", email: "sales@punjabrice.example", phone: "042-3567-1200", leadTimeDays: 7, paymentTerms: "Cash on delivery", notes: "" },
    { name: "Indus Oil and Ghee", email: "trade@indusoil.example", phone: "021-3222-9090", leadTimeDays: 4, paymentTerms: "15 days credit", notes: "Minimum order 10 cartons." },
    { name: "Lahore Spice House", email: "orders@lahorespice.example", phone: "042-3777-4545", leadTimeDays: 6, paymentTerms: "30 days credit", notes: "" },
  ],
  products: [
    { sku: "TEA-950", name: "Black Tea 950g (carton of 12)", unit: "carton", unitCost: 14_400, reorderPoint: 20, reorderQty: 50, supplier: 0, opening: 60, sold: 48 },
    { sku: "TEA-475", name: "Black Tea 475g (carton of 24)", unit: "carton", unitCost: 7_800, reorderPoint: 15, reorderQty: 40, supplier: 0, opening: 80, sold: 20 },
    { sku: "TEA-GRN", name: "Green Tea 100 bags (carton of 36)", unit: "carton", unitCost: 5_400, reorderPoint: 10, reorderQty: 30, supplier: 0, opening: 30, sold: 21 },
    { sku: "RICE-SEL", name: "Sella Rice 25kg", unit: "bag", unitCost: 7_250, reorderPoint: 40, reorderQty: 100, supplier: 1, opening: 120, sold: 70 },
    { sku: "RICE-BAS", name: "Basmati Rice 10kg", unit: "bag", unitCost: 3_900, reorderPoint: 30, reorderQty: 80, supplier: 1, opening: 90, sold: 65 },
    { sku: "OIL-5L", name: "Cooking Oil 5L (carton of 4)", unit: "carton", unitCost: 9_600, reorderPoint: 25, reorderQty: 60, supplier: 2, opening: 100, sold: 30 },
    { sku: "GHEE-1KG", name: "Banaspati Ghee 1kg (carton of 12)", unit: "carton", unitCost: 6_600, reorderPoint: 20, reorderQty: 50, supplier: 2, opening: 50, sold: 32 },
    { sku: "SPC-BIR", name: "Biryani Masala (carton of 72)", unit: "carton", unitCost: 5_040, reorderPoint: 10, reorderQty: 25, supplier: 3, opening: 45, sold: 5 },
    { sku: "SPC-KAR", name: "Karahi Masala (carton of 72)", unit: "carton", unitCost: 4_680, reorderPoint: 10, reorderQty: 25, supplier: 3, opening: 30, sold: 19 },
    { sku: "SALT-800", name: "Iodized Salt 800g (bag of 25)", unit: "bag", unitCost: 1_500, reorderPoint: 30, reorderQty: 60, supplier: 3, opening: 60, sold: 25 },
  ],
  pos: [
    // Received in November: its receipt is part of the stock history.
    { supplier: 1, status: "received", lines: [{ sku: "RICE-SEL", quantity: 100 }], createdAt: "2026-11-20T09:00:00Z", sentAt: "2026-11-20T11:00:00Z", receivedAt: "2026-11-27T10:00:00Z", note: "Monthly rice order." },
    // Sent on 20 December, due 26 December: overdue by the 29th.
    { supplier: 3, status: "sent", lines: [{ sku: "SPC-BIR", quantity: 25 }], createdAt: "2026-12-20T08:30:00Z", sentAt: "2026-12-20T09:00:00Z", note: "" },
  ],
};

// Company B: a neighbourhood mart, selling single items.
const RETAILER: SeedCompany = {
  settings: { approvalThreshold: 25_000, approvalWaitDays: 2, deliveryGraceDays: 1 },
  suppliers: [
    { name: "City Cash and Carry", email: "accounts@citycash.example", phone: "042-3500-1111", leadTimeDays: 2, paymentTerms: "Cash", notes: "" },
    { name: "Fresh Dairy Lahore", email: "orders@freshdairy.example", phone: "0300-1234000", leadTimeDays: 1, paymentTerms: "7 days credit", notes: "Delivers before 8 am." },
    { name: "Model Town Bakery", email: "bakery@modeltown.example", phone: "0321-5550000", leadTimeDays: 1, paymentTerms: "Cash daily", notes: "" },
  ],
  products: [
    { sku: "MLK-1L", name: "Milk 1L", unit: "pack", unitCost: 290, reorderPoint: 48, reorderQty: 120, supplier: 1, opening: 150, sold: 120 },
    { sku: "WTR-15", name: "Mineral Water 1.5L", unit: "bottle", unitCost: 95, reorderPoint: 60, reorderQty: 144, supplier: 1, opening: 288, sold: 88 },
    { sku: "BRD-L", name: "Bread Large", unit: "pcs", unitCost: 180, reorderPoint: 20, reorderQty: 40, supplier: 2, opening: 60, sold: 48 },
    { sku: "EGG-12", name: "Eggs (dozen)", unit: "pack", unitCost: 420, reorderPoint: 15, reorderQty: 30, supplier: 0, opening: 60, sold: 20 },
    { sku: "SGR-1KG", name: "Sugar 1kg", unit: "pack", unitCost: 165, reorderPoint: 40, reorderQty: 100, supplier: 0, opening: 40, sold: 55 },
    { sku: "ATA-10", name: "Wheat Flour 10kg", unit: "bag", unitCost: 1_250, reorderPoint: 10, reorderQty: 20, supplier: 0, opening: 10, sold: 22 },
    { sku: "TEA-190", name: "Black Tea 190g", unit: "pcs", unitCost: 640, reorderPoint: 24, reorderQty: 48, supplier: 0, opening: 80, sold: 30 },
    { sku: "BSC-FAM", name: "Biscuits Family Pack", unit: "pcs", unitCost: 150, reorderPoint: 30, reorderQty: 60, supplier: 0, opening: 90, sold: 57 },
  ],
  pos: [
    // Received on 5 December: its receipt is part of the stock history.
    { supplier: 0, status: "received", lines: [{ sku: "SGR-1KG", quantity: 100 }, { sku: "ATA-10", quantity: 20 }], createdAt: "2026-12-03T10:00:00Z", sentAt: "2026-12-03T10:30:00Z", receivedAt: "2026-12-05T09:00:00Z", note: "" },
    // A draft someone started and never submitted.
    { supplier: 1, status: "draft", lines: [{ sku: "MLK-1L", quantity: 120 }], createdAt: "2026-12-22T07:00:00Z", note: "Milk for the weekend." },
  ],
};

export const COMPANIES: Record<Profile, SeedCompany> = { distributor: DISTRIBUTOR, retailer: RETAILER };

/**
 * Writes one company's sample data. Returns false, and writes nothing, if the company
 * already has products. The caller holds the transaction (the tests roll back theirs).
 */
export async function seedCompany(client: SqlClient, orgId: string, profile: Profile = "distributor"): Promise<boolean> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" is not a company ID this script can seed.`);
  const data = COMPANIES[profile];
  if (!data) throw new Error(`Unknown profile "${profile}": use ${PROFILES.join(" or ")}.`);
  await actAs(client, orgId);
  const existing = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [orgId]);
  if (existing.rows[0]!.n > 0) return false;

  await client.query(
    `INSERT INTO company_settings (org_id, approval_threshold, approval_wait_days, delivery_grace_days, updated_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId, data.settings.approvalThreshold, data.settings.approvalWaitDays, data.settings.deliveryGraceDays, SEED_ACTOR],
  );
  if (data.playbook) {
    await client.query(
      `INSERT INTO company_playbook (org_id, reorder_rules, approvers, review_steps, updated_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id) DO NOTHING`,
      [orgId, data.playbook.reorderRules, data.playbook.approvers, data.playbook.reviewSteps, SEED_ACTOR],
    );
  }

  const supplierIds: string[] = [];
  for (const s of data.suppliers) {
    const { rows } = await client.query<{ supplier_id: string }>(
      `INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING supplier_id`,
      [orgId, s.name, s.email, s.phone, s.leadTimeDays, s.paymentTerms, s.notes],
    );
    supplierIds.push(rows[0]!.supplier_id);
  }

  const productIds = new Map<string, string>();
  const costs = new Map<string, number>();
  for (const p of data.products) {
    const { rows } = await client.query<{ product_id: string }>(
      `INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING product_id`,
      [orgId, p.sku, p.name, p.unit, p.unitCost, p.reorderPoint, p.reorderQty, supplierIds[p.supplier]],
    );
    productIds.set(p.sku, rows[0]!.product_id);
    costs.set(p.sku, p.unitCost);
    await movement(client, orgId, rows[0]!.product_id, p.opening, "receive", "2026-11-01T08:00:00Z", "Opening stock");
    // Spread the sales over the month, in up to three movements.
    const parts = splitSales(p.sold);
    for (const [i, qty] of parts.entries()) {
      await movement(client, orgId, rows[0]!.product_id, -qty, "sale", `2026-12-${String(6 + i * 7).padStart(2, "0")}T17:00:00Z`, "");
    }
  }

  for (const [n, po] of data.pos.entries()) {
    const { rows } = await client.query<{ po_id: string }>(
      `INSERT INTO purchase_orders (org_id, po_no, supplier_id, status, note, created_by, submitted_by, submitted_at, approved_by, approved_at, sent_at, expected_on, received_by, received_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6,
               CASE WHEN $4 = 'draft' THEN NULL ELSE $6 END, CASE WHEN $4 = 'draft' THEN NULL ELSE $7::timestamptz END,
               CASE WHEN $4 = 'draft' THEN NULL ELSE $6 END, CASE WHEN $4 = 'draft' THEN NULL ELSE $7::timestamptz END,
               $8::timestamptz, ($8::timestamptz + make_interval(days => (SELECT lead_time_days FROM suppliers WHERE org_id = $1 AND supplier_id = $3)))::date,
               CASE WHEN $4 = 'received' THEN $6 END, $9::timestamptz, $7::timestamptz, COALESCE($9::timestamptz, $8::timestamptz, $7::timestamptz))
       RETURNING po_id`,
      [orgId, n + 1, supplierIds[po.supplier], po.status, po.note, SEED_ACTOR, po.createdAt, po.sentAt ?? null, po.receivedAt ?? null],
    );
    const poId = rows[0]!.po_id;
    for (const line of po.lines) {
      await client.query("INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)", [
        orgId, poId, productIds.get(line.sku), line.quantity, costs.get(line.sku),
      ]);
    }
    await event(client, orgId, poId, "created", po.createdAt);
    if (po.status !== "draft") {
      await event(client, orgId, poId, "submitted", po.createdAt);
      await event(client, orgId, poId, "approved", po.createdAt);
      await event(client, orgId, poId, "sent", po.sentAt!);
    }
    if (po.status === "received") {
      for (const line of po.lines) {
        await movement(client, orgId, productIds.get(line.sku)!, line.quantity, "receive", po.receivedAt!, `Received with PO-${n + 1}`, poId);
      }
      await event(client, orgId, poId, "received", po.receivedAt!);
    }
  }
  return true;
}

/** Up to three sale movements that add up to `sold`, the largest first. */
function splitSales(sold: number): number[] {
  if (sold <= 0) return [];
  const first = Math.ceil(sold / 2);
  const second = Math.ceil((sold - first) / 2);
  return [first, second, sold - first - second].filter((q) => q > 0);
}

async function movement(client: SqlClient, orgId: string, productId: string, qty: number, reason: string, at: string, note: string, poId: string | null = null) {
  await client.query(
    "INSERT INTO stock_movements (org_id, product_id, qty_change, reason, po_id, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [orgId, productId, qty, reason, poId, note, SEED_ACTOR, at],
  );
}

async function event(client: SqlClient, orgId: string, poId: string, kind: string, at: string) {
  await client.query("INSERT INTO purchase_order_events (org_id, po_id, kind, actor, at) VALUES ($1, $2, $3, $4, $5)", [orgId, poId, kind, SEED_ACTOR, at]);
}

if (import.meta.main) {
  const [orgId, profile] = process.argv.slice(2);
  if (!orgId || !PROFILES.includes(profile as Profile)) {
    console.error(`Give the company's ID and its profile: npm run db:seed -- <org-id> <${PROFILES.join("|")}>`);
    process.exit(1);
  }
  const shared = tenantDatabases()[0]!;
  const client = new pg.Client({ connectionString: shared.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    const seeded = await seedCompany(client, orgId, profile as Profile);
    await client.query("COMMIT");
    console.log(seeded ? `Seeded ${orgId} as the ${profile} on ${shared.host}.` : `${orgId} already has products on ${shared.host}: nothing was written.`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
