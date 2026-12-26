import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import worker from "../src/index";
import { IMPORTS_DLQ, IMPORTS_QUEUE, OUT_OF_RETRIES, deadLetterBatch, importBatch, parseCsv, type ImportMessage } from "../src/imports";
import { asRole } from "./admin";
import { addMember, callTool, connect, removeMember, signUp, type User } from "./helpers";

// Step 12: bulk order imports through Cloudflare Queues. The tests drive the real
// tools, whose messages the test runtime's queue delivers to the Worker's queue()
// handler, and also call the consumer directly with chosen messages, to deliver
// one twice, or to change the user's rights between two batches.

async function seededAdmin(name: string): Promise<{ user: User; token: string }> {
  const user = await signUp(name);
  await asRole("stockroom_owner", (client) => seedCompany(client, user.personalOrgId));
  return { user, token: await connect(user) };
}

async function ok(token: string, tool: string, args: Record<string, unknown> = {}) {
  const reply = await callTool(token, tool, args);
  expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
  return reply.result.structuredContent;
}

async function failText(token: string, tool: string, args: Record<string, unknown>): Promise<string> {
  const reply = await callTool(token, tool, args);
  expect(reply.result?.isError ?? Boolean(reply.error), JSON.stringify(reply)).toBe(true);
  return reply.result?.content?.[0]?.text ?? reply.error?.message ?? "";
}

/** Records an import as bulk_import_orders would, without queueing it, so a test can deliver its batches itself. */
async function recordImport(orgId: string, userId: string, totalRows: number): Promise<string> {
  const importId = crypto.randomUUID();
  await asRole("postgres", (c) => c.query("INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, $2, $3, $4)", [orgId, importId, userId, totalRows]));
  return importId;
}

function message(user: User, importId: string, batch: number, rows: [number, string][], orgId = user.personalOrgId): ImportMessage {
  return {
    tenant: { orgId, userId: user.userId, requestId: crypto.randomUUID() },
    importId,
    batch,
    rows: rows.map(([row, line]) => ({ row, fields: line.split(",") })),
  };
}

async function ordersFor(orgId: string, importId: string): Promise<number> {
  return asRole("postgres", async (c) => Number((await c.query("SELECT count(*) AS n FROM orders WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0].n));
}

async function importRow(orgId: string, importId: string): Promise<{ status: string; stopped_reason: string | null }> {
  return asRole("postgres", async (c) => (await c.query("SELECT status, stopped_reason FROM imports WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0]);
}

const GOOD = ",Rehman Traders,Black Tea 950g,2";

describe("parseCsv", () => {
  it("reads quoted fields and counts lines as a spreadsheet does", () => {
    const records = parseCsv('date,customer,product,quantity\r\n\r\n2026-12-01,"Rehman Traders, Lahore",Black Tea 950g,"5"\n,"Say ""Hi"" Store",Tea,1');
    expect(records).toEqual([
      { line: 1, fields: ["date", "customer", "product", "quantity"] },
      { line: 3, fields: ["2026-12-01", "Rehman Traders, Lahore", "Black Tea 950g", "5"] },
      { line: 4, fields: ["", 'Say "Hi" Store', "Tea", "1"] },
    ]);
  });
});

describe("bulk_import_orders and get_import_status", () => {
  let admin: { user: User; token: string };
  beforeAll(async () => {
    admin = await seededAdmin("Import Admin");
  });

  it("imports in the background, reports bad rows by line, and finishes", async () => {
    const csv = [
      "date,customer,product,quantity",
      "2026-11-01,Rehman Traders,Black Tea 950g,3",
      ",Rehman Traders,Basmati Rice 5kg,1",
      "2026-11-02,No Such Shop,Black Tea 950g,1",
      ",Rehman Traders,Black Tea 950g,zero",
      "2099-01-01,Rehman Traders,Black Tea 950g,1",
      ",Rehman Traders,Black Tea 950g",
    ].join("\n");
    const started = await ok(admin.token, "bulk_import_orders", { csv });
    expect(started).toMatchObject({ totalRows: 6, batches: 1 });

    // The queue delivers the batch within a few seconds (maxBatchTimeout is 5).
    let status = await ok(admin.token, "get_import_status", { importId: started.importId });
    for (let i = 0; i < 60 && !status.finished; i++) {
      await new Promise((r) => setTimeout(r, 500));
      status = await ok(admin.token, "get_import_status", { importId: started.importId });
    }
    expect(status).toMatchObject({ status: "done", finished: true, totalRows: 6, rowsSaved: 2, rowsFailed: 4, rowsWaiting: 0, moreFailures: 0 });
    expect(status.failures.map((f: { row: number }) => f.row)).toEqual([4, 5, 6, 7]);
    expect(status.failures[0].reason).toContain('No customer called "No Such Shop"');
    expect(status.failures[1].reason).toContain("whole number");
    expect(status.failures[2].reason).toContain("future");
    expect(status.failures[3].reason).toContain("3 columns");
    expect(await ordersFor(admin.user.personalOrgId, started.importId)).toBe(2);
    // With no importId, the newest import.
    expect((await ok(admin.token, "get_import_status")).importId).toBe(started.importId);
  }, 60_000);

  it("refuses a wrong header, an empty CSV and too many rows, importing nothing", async () => {
    expect(await failText(admin.token, "bulk_import_orders", { csv: "customer,product\nA,B" })).toContain("date,customer,product,quantity");
    expect(await failText(admin.token, "bulk_import_orders", { csv: "date,customer,product,quantity\n" })).toContain("no rows");
    const big = ["date,customer,product,quantity", ...Array.from({ length: 501 }, () => GOOD)].join("\n");
    expect(await failText(admin.token, "bulk_import_orders", { csv: big })).toContain("the most one import takes is 500");
  });

  it("is for admins only", async () => {
    const member = await signUp("Import Member");
    await addMember(member, admin.user.personalOrgId, "member");
    const token = await connect(member, admin.user.personalOrgId);
    expect(await failText(token, "bulk_import_orders", { csv: `date,customer,product,quantity\n${GOOD}` })).toContain("only admins");
  });

  it("shows a user only their own imports", async () => {
    const other = await signUp("Import Other Admin");
    await addMember(other, admin.user.personalOrgId, "admin");
    const token = await connect(other, admin.user.personalOrgId);
    const mine = await ok(admin.token, "get_import_status");
    expect(await failText(token, "get_import_status", { importId: mine.importId })).toContain("No import");
  });
});

describe("the consumer", () => {
  it("never saves a row twice when a batch is delivered again", async () => {
    const { user } = await seededAdmin("Import Retry");
    const importId = await recordImport(user.personalOrgId, user.userId, 3);
    const body = message(user, importId, 1, [[2, GOOD], [3, GOOD], [4, ",Nobody,Black Tea 950g,1"]]);
    await importBatch(body);
    await importBatch(body);
    await Promise.all([importBatch(body), importBatch(body)]);
    expect(await ordersFor(user.personalOrgId, importId)).toBe(2);
    const rows = await asRole("postgres", async (c) => (await c.query("SELECT count(*) AS n FROM import_rows WHERE org_id = $1 AND import_id = $2", [user.personalOrgId, importId])).rows[0].n);
    expect(Number(rows)).toBe(3);
    expect((await importRow(user.personalOrgId, importId)).status).toBe("done");
  });

  it("refuses the remaining batches once the user is removed mid-import", async () => {
    const { user } = await seededAdmin("Import Removed");
    const importId = await recordImport(user.personalOrgId, user.userId, 4);
    await importBatch(message(user, importId, 1, [[2, GOOD], [3, GOOD]]));
    await removeMember(user, user.personalOrgId);
    await importBatch(message(user, importId, 2, [[4, GOOD], [5, GOOD]]));
    expect(await ordersFor(user.personalOrgId, importId)).toBe(2);
    expect(await importRow(user.personalOrgId, importId)).toEqual({ status: "refused", stopped_reason: expect.stringContaining("no longer a member") });
  });

  it("refuses the remaining batches once the user is demoted mid-import", async () => {
    const { user } = await seededAdmin("Import Demoted");
    const importId = await recordImport(user.personalOrgId, user.userId, 4);
    await importBatch(message(user, importId, 1, [[2, GOOD], [3, GOOD]]));
    await env.DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind("member", user.userId, user.personalOrgId).run();
    await importBatch(message(user, importId, 2, [[4, GOOD], [5, GOOD]]));
    expect(await ordersFor(user.personalOrgId, importId)).toBe(2);
    expect(await importRow(user.personalOrgId, importId)).toEqual({ status: "refused", stopped_reason: expect.stringContaining("no longer an admin") });
  });

  it("can't write into another company, whatever the envelope says", async () => {
    const a = await seededAdmin("Import Company A");
    const b = await seededAdmin("Import Company B");
    const importA = await recordImport(a.user.personalOrgId, a.user.userId, 1);

    // B's company in the envelope, A's import: B's row-level security can't see it.
    await addMember(a.user, b.user.personalOrgId, "admin");
    await importBatch(message(a.user, importA, 1, [[2, GOOD]], b.user.personalOrgId));
    // A's company, but another admin of A in the envelope: not who started it.
    await addMember(b.user, a.user.personalOrgId, "admin");
    await importBatch(message(b.user, importA, 1, [[2, GOOD]], a.user.personalOrgId));

    expect(await ordersFor(a.user.personalOrgId, importA)).toBe(0);
    expect(await ordersFor(b.user.personalOrgId, importA)).toBe(0);
    expect((await importRow(a.user.personalOrgId, importA)).status).toBe("running");
  });

  it("marks a dead-lettered batch's rows failed, so the import still finishes", async () => {
    const { user } = await seededAdmin("Import Dead Letter");
    const importId = await recordImport(user.personalOrgId, user.userId, 3);
    await importBatch(message(user, importId, 1, [[2, GOOD]]));
    await deadLetterBatch(message(user, importId, 2, [[2, GOOD], [3, GOOD], [4, GOOD]]));
    const token = await connect(user);
    const status = await ok(token, "get_import_status", { importId });
    expect(status).toMatchObject({ status: "done", rowsSaved: 1, rowsFailed: 2 });
    expect(status.failures[0].reason).toBe(OUT_OF_RETRIES);
  });

  it("acks a malformed message, and retries one whose database can't be reached", async () => {
    const { user } = await seededAdmin("Import Queue Handler");
    const importId = await recordImport(user.personalOrgId, user.userId, 1);
    // A tenants row naming a database this Worker doesn't have: resolveRoute throws.
    await asRole("postgres", (c) => c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_NOPE')", [user.personalOrgId]));
    const batch = createMessageBatch<unknown>(IMPORTS_QUEUE, [
      { id: "bad", timestamp: Date.now(), attempts: 1, body: { hello: "world" } },
      { id: "unreachable", timestamp: Date.now(), attempts: 1, body: message(user, importId, 1, [[2, GOOD]]) },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toEqual(["bad"]);
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["unreachable"]);
    await asRole("postgres", (c) => c.query("DELETE FROM tenants WHERE org_id = $1", [user.personalOrgId]));
  });

  it("sends dead-letter queue messages to the dead-letter handler", async () => {
    const { user } = await seededAdmin("Import DLQ Handler");
    const importId = await recordImport(user.personalOrgId, user.userId, 1);
    const batch = createMessageBatch<unknown>(IMPORTS_DLQ, [{ id: "dead", timestamp: Date.now(), attempts: 4, body: message(user, importId, 1, [[2, GOOD]]) }]);
    const ctx = createExecutionContext();
    await worker.queue(batch);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["dead"]);
    expect(await ordersFor(user.personalOrgId, importId)).toBe(0);
    expect((await importRow(user.personalOrgId, importId)).status).toBe("done");
  });
});
