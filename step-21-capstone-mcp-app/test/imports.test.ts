import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { IMPORTS_DLQ, IMPORTS_QUEUE, OUT_OF_RETRIES, deadLetterBatch, importBatch, parseCsv, type ImportKind, type ImportMessage } from "../src/imports";
import { asRole, setCompany } from "./admin";
import { addMember, connect, removeMember, signUp, type User } from "./helpers";
import { fails, ok, onHand, seededManager, type Seeded } from "./seed";

// Extra: CSV stock counts and price lists through Cloudflare Queues. The tests drive
// the real tools, whose messages the test runtime's queue delivers to the Worker's
// queue() handler, and also call the consumer directly with chosen messages, to
// deliver one twice, or to change the user's rights between two batches.

/** Records an import as import_stock_csv would, without queueing it, so a test can deliver its batches itself. */
async function recordImport(orgId: string, userId: string, totalRows: number, kind: ImportKind = "stock_count"): Promise<string> {
  const importId = crypto.randomUUID();
  await asRole("postgres", (c) =>
    c.query("INSERT INTO stock_imports (org_id, import_id, kind, started_by, total_rows) VALUES ($1, $2, $3, $4, $5)", [orgId, importId, kind, userId, totalRows]),
  );
  return importId;
}

function message(user: User, importId: string, batch: number, rows: [number, string][], orgId = user.personalOrgId, kind: ImportKind = "stock_count"): ImportMessage {
  return {
    tenant: { orgId, userId: user.userId, requestId: crypto.randomUUID() },
    importId,
    kind,
    batch,
    rows: rows.map(([row, line]) => ({ row, fields: line.split(",") })),
  };
}

async function movementsFor(orgId: string, importId: string): Promise<number> {
  return asRole("postgres", async (c) => Number((await c.query("SELECT count(*) AS n FROM stock_movements WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0].n));
}

async function importRow(orgId: string, importId: string): Promise<{ status: string; stopped_reason: string | null }> {
  return asRole("postgres", async (c) => (await c.query("SELECT status, stopped_reason FROM stock_imports WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0]);
}

async function unitCost(orgId: string, sku: string): Promise<number> {
  return asRole("stockroom_owner", async (c) => {
    await setCompany(c, orgId);
    return Number((await c.query("SELECT unit_cost FROM products WHERE org_id = $1 AND sku = $2", [orgId, sku])).rows[0].unit_cost);
  });
}

async function untilFinished(token: string, importId: string) {
  // The queue delivers the batch within a few seconds (maxBatchTimeout is 5).
  let status = await ok(token, "get_import_status", { importId });
  for (let i = 0; i < 60 && !status.finished; i++) {
    await new Promise((r) => setTimeout(r, 500));
    status = await ok(token, "get_import_status", { importId });
  }
  return status;
}

describe("parseCsv", () => {
  it("reads quoted fields and counts lines as a spreadsheet does", () => {
    const records = parseCsv('sku,counted\r\n\r\nTEA-950,"5"\n"SPC-""X""",1');
    expect(records).toEqual([
      { line: 1, fields: ["sku", "counted"] },
      { line: 3, fields: ["TEA-950", "5"] },
      { line: 4, fields: ['SPC-"X"', "1"] },
    ]);
  });
});

describe("import_stock_csv and get_import_status", () => {
  let manager: Seeded;
  beforeAll(async () => {
    manager = await seededManager("Import Manager");
  });

  it("applies a stock count in the background, reports bad rows by line, and finishes", async () => {
    const csv = ["sku,counted", "TEA-475,55", "tea-grn,9", "NO-SUCH,1", "OIL-5L,lots", "SALT-800"].join("\n");
    const started = await ok(manager.token, "import_stock_csv", { kind: "stock_count", csv }, true);
    expect(started).toMatchObject({ totalRows: 5, batches: 1 });
    const status = await untilFinished(manager.token, started.importId);
    expect(status).toMatchObject({ kind: "stock_count", status: "done", finished: true, totalRows: 5, rowsSaved: 2, rowsFailed: 3, rowsWaiting: 0 });
    expect(status.failures.map((f: { row: number }) => f.row)).toEqual([4, 5, 6]);
    expect(status.failures[0].reason).toContain("No product with SKU NO-SUCH");
    expect(status.failures[1].reason).toContain("whole number");
    expect(status.failures[2].reason).toContain("1 columns");
    // The count SETS the quantity: 55 now, whatever it was.
    expect(await onHand(manager.orgId, "TEA-475")).toBe(55);
    // TEA-GRN was already 9: a matching count saves the row and writes no movement.
    expect(await onHand(manager.orgId, "TEA-GRN")).toBe(9);
    expect(await movementsFor(manager.orgId, started.importId)).toBe(1);
    // With no importId, the newest import.
    expect((await ok(manager.token, "get_import_status")).importId).toBe(started.importId);
  }, 60_000);

  it("applies a price list, and leaves the prices of existing purchase orders alone", async () => {
    const before = await ok(manager.token, "get_purchase_order", { poNumber: "PO-2" });
    const started = await ok(manager.token, "import_stock_csv", { kind: "price_list", csv: "sku,unit_cost\nSPC-BIR,5500\nSALT-800,1600.50\nRICE-BAS,0" }, true);
    const status = await untilFinished(manager.token, started.importId);
    expect(status).toMatchObject({ status: "done", rowsSaved: 2, rowsFailed: 1 });
    expect(status.failures[0].reason).toContain("more than 0");
    expect(await unitCost(manager.orgId, "SPC-BIR")).toBe(5500);
    expect(await unitCost(manager.orgId, "SALT-800")).toBe(1600.5);
    expect((await ok(manager.token, "get_purchase_order", { poNumber: "PO-2" })).totalPkr).toBe(before.totalPkr);
  }, 60_000);

  it("asks for confirmation first, and changes nothing until then", async () => {
    const first = await fails(manager.token, "import_stock_csv", { kind: "stock_count", csv: "sku,counted\nOIL-5L,1" });
    expect(first).toContain("confirmationToken");
    expect(await onHand(manager.orgId, "OIL-5L")).toBe(70);
  });

  it("refuses a wrong header, an empty CSV and too many rows, importing nothing", async () => {
    expect(await fails(manager.token, "import_stock_csv", { kind: "stock_count", csv: "sku,unit_cost\nTEA-950,1" }, true)).toContain("sku,counted");
    expect(await fails(manager.token, "import_stock_csv", { kind: "price_list", csv: "sku,unit_cost\n" }, true)).toContain("no rows");
    const big = ["sku,counted", ...Array.from({ length: 2001 }, () => "TEA-950,1")].join("\n");
    expect(await fails(manager.token, "import_stock_csv", { kind: "stock_count", csv: big }, true)).toContain("the most one import takes is 2000");
  });

  it("is for managers only", async () => {
    const staff = await signUp("Import Staff");
    await addMember(staff, manager.orgId, "member");
    const token = await connect(staff, manager.orgId);
    expect(await fails(token, "import_stock_csv", { kind: "stock_count", csv: "sku,counted\nTEA-950,1" }, true)).toContain("only managers");
  });

  it("shows a user only their own imports", async () => {
    const other = await signUp("Import Other Manager");
    await addMember(other, manager.orgId, "admin");
    const token = await connect(other, manager.orgId);
    const mine = await ok(manager.token, "get_import_status");
    expect(await fails(token, "get_import_status", { importId: mine.importId })).toContain("No import");
  });
});

describe("the consumer", () => {
  it("never counts a row twice when a batch is delivered again", async () => {
    const { user, orgId } = await seededManager("Import Retry");
    const importId = await recordImport(orgId, user.userId, 3);
    const body = message(user, importId, 1, [[2, "TEA-950,30"], [3, "OIL-5L,71"], [4, "NOPE-1,1"]]);
    await importBatch(body);
    await importBatch(body);
    await Promise.all([importBatch(body), importBatch(body)]);
    expect(await movementsFor(orgId, importId)).toBe(2);
    expect(await onHand(orgId, "TEA-950")).toBe(30);
    expect(await onHand(orgId, "OIL-5L")).toBe(71);
    const rows = await asRole("postgres", async (c) => (await c.query("SELECT count(*) AS n FROM stock_import_rows WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0].n);
    expect(Number(rows)).toBe(3);
    expect((await importRow(orgId, importId)).status).toBe("done");
  });

  it("refuses the remaining batches once the user is removed mid-import", async () => {
    const { user, orgId } = await seededManager("Import Removed");
    const importId = await recordImport(orgId, user.userId, 4);
    await importBatch(message(user, importId, 1, [[2, "TEA-950,1"], [3, "OIL-5L,1"]]));
    await removeMember(user, orgId);
    await importBatch(message(user, importId, 2, [[4, "SALT-800,1"], [5, "SPC-KAR,1"]]));
    expect(await movementsFor(orgId, importId)).toBe(2);
    expect(await importRow(orgId, importId)).toEqual({ status: "refused", stopped_reason: expect.stringContaining("no longer a member") });
  });

  it("refuses the remaining batches once the user is demoted mid-import", async () => {
    const { user, orgId } = await seededManager("Import Demoted");
    const importId = await recordImport(orgId, user.userId, 4);
    await importBatch(message(user, importId, 1, [[2, "TEA-950,1"], [3, "OIL-5L,1"]]));
    await env.DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind("member", user.userId, orgId).run();
    await importBatch(message(user, importId, 2, [[4, "SALT-800,1"], [5, "SPC-KAR,1"]]));
    expect(await movementsFor(orgId, importId)).toBe(2);
    expect(await importRow(orgId, importId)).toEqual({ status: "refused", stopped_reason: expect.stringContaining("no longer a manager") });
  });

  it("can't write into another company, whatever the envelope says", async () => {
    const a = await seededManager("Import Company A");
    const b = await seededManager("Import Company B");
    const importA = await recordImport(a.orgId, a.user.userId, 1);

    // B's company in the envelope, A's import: B's row-level security can't see it.
    await addMember(a.user, b.orgId, "admin");
    await importBatch(message(a.user, importA, 1, [[2, "TEA-950,1"]], b.orgId));
    // A's company, but another manager of A in the envelope: not who started it.
    await addMember(b.user, a.orgId, "admin");
    await importBatch(message(b.user, importA, 1, [[2, "TEA-950,1"]], a.orgId));

    expect(await movementsFor(a.orgId, importA)).toBe(0);
    expect(await movementsFor(b.orgId, importA)).toBe(0);
    expect(await onHand(a.orgId, "TEA-950")).toBe(12);
    expect(await onHand(b.orgId, "TEA-950")).toBe(12);
    expect((await importRow(a.orgId, importA)).status).toBe("running");
  });

  it("marks a dead-lettered batch's rows failed, so the import still finishes", async () => {
    const { user, orgId, token } = await seededManager("Import Dead Letter");
    const importId = await recordImport(orgId, user.userId, 3);
    await importBatch(message(user, importId, 1, [[2, "TEA-950,1"]]));
    await deadLetterBatch(message(user, importId, 2, [[2, "TEA-950,1"], [3, "OIL-5L,1"], [4, "SALT-800,1"]]));
    const status = await ok(token, "get_import_status", { importId });
    expect(status).toMatchObject({ status: "done", rowsSaved: 1, rowsFailed: 2 });
    expect(status.failures[0].reason).toBe(OUT_OF_RETRIES);
  });

  it("acks a malformed message, and sends dead-letter messages to the dead-letter handler", async () => {
    const { user, orgId } = await seededManager("Import Queue Handler");
    const importId = await recordImport(orgId, user.userId, 1);
    const main = createMessageBatch<unknown>(IMPORTS_QUEUE, [{ id: "bad", timestamp: Date.now(), attempts: 1, body: { hello: "world" } }]);
    const ctx = createExecutionContext();
    await worker.queue(main);
    expect((await getQueueResult(main, ctx)).explicitAcks).toEqual(["bad"]);

    const dead = createMessageBatch<unknown>(IMPORTS_DLQ, [{ id: "dead", timestamp: Date.now(), attempts: 4, body: message(user, importId, 1, [[2, "TEA-950,1"]]) }]);
    const ctx2 = createExecutionContext();
    await worker.queue(dead);
    expect((await getQueueResult(dead, ctx2)).explicitAcks).toEqual(["dead"]);
    expect(await movementsFor(orgId, importId)).toBe(0);
    expect((await importRow(orgId, importId)).status).toBe("done");
  });
});
