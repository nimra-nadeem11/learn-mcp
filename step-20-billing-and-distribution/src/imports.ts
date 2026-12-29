import { withSpan } from "./tracing";
import { getPlan, planDroppedSince } from "./billing";
import { planIdSchema } from "./plans";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Tx } from "./db";
import { publishAfterCommit } from "./events";
import { createOrder } from "./orders";
import { forTenant, resolveRoute } from "./router";
import { currentRole, tenantEnvelope, tenantEnvelopeSchema, type Role, type TenantContext } from "./tenant";
import { RecoverableError } from "./tool-errors";

// Step 12: bulk order imports in the background, with Cloudflare Queues.
//
// bulk_import_orders (the PRODUCER) checks the CSV, records the import in Neon,
// splits the rows into batches of 50 and puts each batch on the order-imports queue
// as one message, then answers at once. The Worker's queue() handler (the CONSUMER)
// saves the rows later, a few messages at a time. Nothing waits in memory: the queue
// holds the work, and Neon holds what has been done.
//
// A queue delivers each message AT LEAST once, so a batch can arrive twice. Every
// write is keyed by the import ID and the CSV row number, so a second delivery finds
// its rows done and skips them.

/** The most a CSV may hold. It travels inside the tool call, through the model's context. */
export const CSV_MAX_CHARS = 100_000;
export const IMPORT_MAX_ROWS = 500;
/** Rows per queue message. 500 rows make at most 10 messages, well under 128 KB each. */
export const BATCH_ROWS = 50;
/** Who may import orders. A bulk import is a big change, so admins only. */
export const IMPORT_ROLES: readonly Role[] = ["admin"];

export const CSV_HEADER = ["date", "customer", "product", "quantity"] as const;

// ------------------------------------------------------------------ the message

/** One queue message: a batch of raw CSV rows, and who the work is for. */
export const importMessageSchema = z.strictObject({
  // Step 7's tenant envelope: the company, the user and the request that started
  // the import. It says who the work is for, not that they may still do it.
  tenant: tenantEnvelopeSchema,
  importId: z.uuid(),
  batch: z.number().int().min(1).max(IMPORT_MAX_ROWS / BATCH_ROWS),
  rows: z
    .array(
      z.strictObject({
        // The row's line in the CSV, the header being line 1.
        row: z.number().int().min(2).max(IMPORT_MAX_ROWS + 1),
        fields: z.array(z.string().max(1_000)).max(20),
      }),
    )
    .min(1)
    .max(BATCH_ROWS),
  // Step 20: the plan the company was on when the import started. Optional, so messages
  // queued before step 20 still parse. A lower plan at a batch stops the import.
  plan: planIdSchema.optional(),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

// ------------------------------------------------------------------- CSV parsing

/**
 * Splits CSV text into records, each with the line it starts on. Fields may be
 * quoted ("Rehman Traders, Lahore"), with "" for a quote inside. Blank lines are
 * skipped but still counted, so line numbers match what a spreadsheet shows.
 */
export function parseCsv(text: string): { line: number; fields: string[] }[] {
  const records: { line: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let startLine = 1;
  let sawAnything = false;

  const endRecord = () => {
    fields.push(field);
    if (sawAnything) records.push({ line: startLine, fields: fields.map((f) => f.trim()) });
    fields = [];
    field = "";
    sawAnything = false;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        if (c === "\n") line++;
        field += c;
      }
      continue;
    }
    if (c === '"') {
      quoted = true;
      sawAnything = true;
    } else if (c === ",") {
      fields.push(field);
      field = "";
      sawAnything = true;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRecord();
      line++;
      startLine = line;
    } else {
      if (c.trim() !== "") sawAnything = true;
      field += c;
    }
  }
  if (quoted) throw new RecoverableError(`A quote that opens on line ${startLine} is never closed, so nothing was imported. Close the quote, or remove it, and try again.`);
  endRecord();
  return records;
}

// ------------------------------------------------------------------ the producer

export interface StartedImport {
  importId: string;
  totalRows: number;
  batches: number;
}

/**
 * Checks the CSV, records the import, and puts its batches on the queue. Mistakes
 * in the CSV's shape are RecoverableErrors that say how to fix them. Mistakes in
 * a row's values are left to the consumer, which reports each bad row by number.
 */
export async function startImport(tenant: TenantContext, csv: string): Promise<StartedImport> {
  const records = parseCsv(csv);
  const header = records.shift();
  const expected = CSV_HEADER.join(",");
  if (!header || header.fields.map((f) => f.toLowerCase()).join(",") !== expected) {
    throw new RecoverableError(
      `The first line must be the header ${expected}, so nothing was imported. Put that header first, then one order per line, for example: 2026-12-01,Rehman Traders,Black Tea 950g,5 (leave the date empty for today).`,
    );
  }
  if (records.length === 0) throw new RecoverableError("The CSV has a header but no rows, so nothing was imported. Add one order per line under the header.");
  if (records.length > IMPORT_MAX_ROWS) {
    throw new RecoverableError(`The CSV has ${records.length} rows; the most one import takes is ${IMPORT_MAX_ROWS}. Nothing was imported. Split it into imports of ${IMPORT_MAX_ROWS} rows or fewer.`);
  }
  const lastLine = records[records.length - 1]!.line;
  if (lastLine > IMPORT_MAX_ROWS + 1) {
    throw new RecoverableError(`The CSV runs to line ${lastLine}; with its blank lines it must end by line ${IMPORT_MAX_ROWS + 1}. Nothing was imported. Remove the blank lines and try again.`);
  }

  const importId = crypto.randomUUID();
  await forTenant(tenant, (tx) =>
    tx.query("INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, $2, $3, $4)", [tenant.orgId, importId, tenant.userId, records.length]),
  );

  // Step 20: the plan it starts on, so a later cancellation stops the remaining batches.
  const { plan } = await getPlan(tenant);
  const messages: { body: ImportMessage }[] = [];
  for (let i = 0; i < records.length; i += BATCH_ROWS) {
    messages.push({
      body: {
        tenant: tenantEnvelope(tenant),
        importId,
        batch: messages.length + 1,
        rows: records.slice(i, i + BATCH_ROWS).map((r) => ({ row: r.line, fields: r.fields })),
        plan,
      },
    });
  }
  try {
    // One call for every batch: at most 10 messages, well under sendBatch's limits.
    await withSpan("queue.send", { "queue.name": IMPORTS_QUEUE, "queue.messages": messages.length, "stockroom.org_id": tenant.orgId }, () =>
      env.ORDER_IMPORTS.sendBatch(messages),
    );
  } catch (error) {
    // The import is recorded but nothing is queued, so it would never finish. Mark it
    // failed, so get_import_status tells the truth, and say plainly to try again.
    console.error(JSON.stringify({ event: "import_queue_send_failed", requestId: tenant.requestId, orgId: tenant.orgId, importId, error: (error as Error).name }));
    await forTenant(tenant, (tx) =>
      tx.query("UPDATE imports SET status = 'failed', stopped_reason = $3, finished_at = now() WHERE org_id = $1 AND import_id = $2", [
        tenant.orgId,
        importId,
        "The batches could not be queued, so nothing was imported.",
      ]),
    );
    throw new RecoverableError("Stockroom couldn't queue the import just now, so nothing was imported. Wait a few seconds and call bulk_import_orders again with the same CSV.");
  }
  return { importId, totalRows: records.length, batches: messages.length };
}

// ------------------------------------------------------------------ the consumer

/** A row's values, checked. The CSV holds text, so the numbers are parsed here. */
const rowSchema = z.object({
  date: z.union([z.literal("").transform(() => undefined), z.iso.date({ error: "the date must be YYYY-MM-DD, or empty for today" })]),
  customer: z.string().min(1, { error: "the customer is empty" }).max(100, { error: "the customer name is longer than 100 characters" }),
  product: z.string().min(1, { error: "the product is empty" }).max(100, { error: "the product name is longer than 100 characters" }),
  quantity: z
    .string()
    .regex(/^\d{1,5}$/, { error: "the quantity must be a whole number from 1 to 10000" })
    .transform(Number)
    .pipe(z.number().int().min(1, { error: "the quantity must be a whole number from 1 to 10000" }).max(10_000, { error: "the quantity must be a whole number from 1 to 10000" })),
});

/** Turns a row's fields into order values, or a short reason it can't be saved. */
function checkRow(fields: string[]): { ok: true; date: string | undefined; customer: string; product: string; quantity: number } | { ok: false; reason: string } {
  if (fields.length !== CSV_HEADER.length) {
    return { ok: false, reason: `The row has ${fields.length} columns; it needs ${CSV_HEADER.length}: ${CSV_HEADER.join(", ")}.` };
  }
  const [date, customer, product, quantity] = fields as [string, string, string, string];
  const parsed = rowSchema.safeParse({ date, customer, product, quantity });
  if (!parsed.success) {
    const what = parsed.error.issues[0]?.message ?? "a value is not valid";
    return { ok: false, reason: `Not saved: ${what}.` };
  }
  return { ok: true, ...parsed.data };
}

/** The first sentence of an error, which says what was wrong, kept short for the row's reason. */
function shortReason(message: string): string {
  const first = message.split(/(?<=\.)\s/)[0] ?? message;
  return first.length <= 300 ? first : `${first.slice(0, 297)}...`;
}

/** What a log line about an import may hold: IDs and codes, never a row's values. */
function logImport(event: string, body: { tenant: { requestId: string; orgId: string }; importId: string; batch: number }, extra: Record<string, unknown> = {}) {
  console.warn(JSON.stringify({ event, requestId: body.tenant.requestId, orgId: body.tenant.orgId, importId: body.importId, batch: body.batch, ...extra }));
}

/** Marks the import done once every row is saved or failed. */
async function finishIfComplete(tx: Tx, orgId: string, importId: string): Promise<void> {
  await tx.query(
    `UPDATE imports SET status = 'done', finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status = 'running'
       AND (SELECT count(*) FROM import_rows r WHERE r.org_id = $1 AND r.import_id = $2) >= total_rows`,
    [orgId, importId],
  );
}

/**
 * Locks and reads the import, and checks the message belongs to it: the same
 * company (row-level security sees to that) and the same user who started it.
 * Returns its status, or null when the message must be dropped.
 */
async function lockImport(tx: Tx, body: ImportMessage): Promise<string | null> {
  // FOR UPDATE: two batches of the same import take turns, so the last one to finish
  // sees every row counted and marks the import done.
  const { rows } = await tx.query<{ started_by: string; status: string }>("SELECT started_by, status FROM imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE", [
    body.tenant.orgId,
    body.importId,
  ]);
  const found = rows[0];
  if (!found) {
    logImport("import_not_found", body);
    return null;
  }
  if (found.started_by !== body.tenant.userId) {
    // The envelope's user isn't the one who started this import. Never write for it.
    logImport("import_envelope_mismatch", body);
    return null;
  }
  return found.status;
}

/**
 * One message from the order-imports queue. It returns normally when the message
 * is finished with (saved, reported, refused or dropped), and throws only for a
 * failure worth retrying: Neon, Hyperdrive or D1 not answering.
 */
export async function importBatch(raw: unknown): Promise<void> {
  const parsed = importMessageSchema.safeParse(raw);
  if (!parsed.success) {
    // A message of the wrong shape will be just as wrong next time: don't retry it.
    console.error(JSON.stringify({ event: "import_message_invalid" }));
    return;
  }
  const body = parsed.data;
  const { orgId, userId } = body.tenant;

  // The company's database, from the tenants table, as for a request. Then the
  // user's role RIGHT NOW: they may have been removed or demoted since they started
  // the import, and the role they had then counts for nothing.
  const route = await resolveRoute(orgId);
  const role = await currentRole(env.DB, userId, orgId);
  // Step 20: and the company's plan RIGHT NOW, from Neon: a cancellation since the
  // import started stops the rows not yet saved.
  const planDropped = await planDroppedSince(orgId, body.plan);

  await forTenant({ orgId, database: route.database }, async (tx) => {
    const status = await lockImport(tx, body);
    if (status !== "running") return; // dropped, refused, failed or already done

    if (!role || !IMPORT_ROLES.includes(role)) {
      const reason = role
        ? "Stopped: the user who started this import is no longer an admin of the company, so the remaining rows were not imported."
        : "Stopped: the user who started this import is no longer a member of the company, so the remaining rows were not imported.";
      await tx.query("UPDATE imports SET status = 'refused', stopped_reason = $3, finished_at = now() WHERE org_id = $1 AND import_id = $2", [orgId, body.importId, reason]);
      logImport("import_refused", body, { role: role ?? "none" });
      return;
    }
    if (planDropped) {
      const reason = "Stopped: the company's plan changed (cancelled or downgraded) after this import started, so the remaining rows were not imported.";
      await tx.query("UPDATE imports SET status = 'refused', stopped_reason = $3, finished_at = now() WHERE org_id = $1 AND import_id = $2", [orgId, body.importId, reason]);
      logImport("import_refused", body, { reason: "plan_changed" });
      return;
    }

    // Rows a previous delivery of this message already finished.
    const done = await tx.query<{ row_number: number }>("SELECT row_number FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])", [
      orgId,
      body.importId,
      body.rows.map((r) => r.row),
    ]);
    const finished = new Set(done.rows.map((r) => r.row_number));

    for (const { row, fields } of body.rows) {
      if (finished.has(row)) continue;
      const checked = checkRow(fields);
      if (!checked.ok) {
        await tx.query("INSERT INTO import_rows (org_id, import_id, row_number, saved, reason) VALUES ($1, $2, $3, false, $4)", [orgId, body.importId, row, checked.reason]);
        continue;
      }
      // A savepoint per row: a row that fails takes back only its own writes, and the
      // rows before it in this batch stay saved.
      await tx.query("SAVEPOINT import_row");
      try {
        const order = await createOrder(tx, orgId, {
          customer: checked.customer,
          date: checked.date ?? null,
          items: [{ product: checked.product, quantity: checked.quantity }],
          importRow: { importId: body.importId, row },
          // Step 15: the user who started the import, and their request.
          cause: { userId, requestId: body.tenant.requestId },
        });
        await tx.query("INSERT INTO import_rows (org_id, import_id, row_number, saved, order_no) VALUES ($1, $2, $3, true, $4)", [orgId, body.importId, row, order.orderNo]);
        await tx.query("RELEASE SAVEPOINT import_row");
      } catch (error) {
        // A row the user can fix (an unknown customer, a future date) is reported and
        // the import goes on. Anything else is ours: throw, so the whole message is
        // rolled back and retried, and the retry skips nothing it shouldn't.
        if (!(error instanceof RecoverableError)) throw error;
        await tx.query("ROLLBACK TO SAVEPOINT import_row");
        await tx.query("INSERT INTO import_rows (org_id, import_id, row_number, saved, reason) VALUES ($1, $2, $3, false, $4)", [orgId, body.importId, row, shortReason(error.message)]);
      }
    }
    await finishIfComplete(tx, orgId, body.importId);
  });
  // Step 15: the batch's orders are committed with their events; let them go out.
  // (A batch that saved nothing sends a message that finds nothing to deliver.)
  await publishAfterCommit({ orgId, userId, requestId: body.tenant.requestId });
}

export const OUT_OF_RETRIES = "Not saved: the server failed to process this row's batch after several tries. Import this row again later.";

/**
 * One message from the dead-letter queue: a batch that ran out of retries. Its rows
 * that aren't done yet are marked failed, so the import still finishes instead of
 * waiting for ever. It writes no orders, only the report.
 */
export async function deadLetterBatch(raw: unknown): Promise<void> {
  const parsed = importMessageSchema.safeParse(raw);
  if (!parsed.success) {
    console.error(JSON.stringify({ event: "import_dead_letter_invalid" }));
    return;
  }
  const body = parsed.data;
  const route = await resolveRoute(body.tenant.orgId);
  await forTenant({ orgId: body.tenant.orgId, database: route.database }, async (tx) => {
    const status = await lockImport(tx, body);
    if (status !== "running") return;
    await tx.query(
      `INSERT INTO import_rows (org_id, import_id, row_number, saved, reason)
       SELECT $1, $2, r, false, $4 FROM unnest($3::int[]) AS r
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [body.tenant.orgId, body.importId, body.rows.map((r) => r.row), OUT_OF_RETRIES],
    );
    logImport("import_batch_dead_lettered", body);
    await finishIfComplete(tx, body.tenant.orgId, body.importId);
  });
}

export const IMPORTS_QUEUE = "learn-mcp-step-20-order-imports";
export const IMPORTS_DLQ = "learn-mcp-step-20-order-imports-dlq";

/**
 * The Worker's queue() handler. Each message is acked once it is finished with, or
 * retried on its own (30 seconds later, as cloudflare.config.ts says) when Neon,
 * Hyperdrive or D1 didn't answer. One bad message never holds up the others.
 */
export async function consumeQueue(batch: MessageBatch<unknown>): Promise<void> {
  // Matched by the end of the name: staging adds "-staging" to every queue name (step 18).
  const handle = batch.queue.endsWith("-order-imports-dlq") ? deadLetterBatch : importBatch;
  for (const message of batch.messages) {
    try {
      await handle(message.body);
      message.ack();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      console.error(JSON.stringify({ event: "import_batch_retry", queue: batch.queue, attempts: message.attempts, code: typeof code === "string" ? code : (error as Error).name }));
      message.retry();
    }
  }
}

// --------------------------------------------------------------------- the status

export const FAILURES_SHOWN = 10;

export const importStatusOutput = z.object({
  importId: z.string(),
  status: z.enum(["running", "done", "refused", "failed"]).describe("running: still importing. done: every row saved or failed. refused or failed: stopped, see stoppedReason."),
  finished: z.boolean().describe("True once nothing more will happen to this import."),
  startedAt: z.string(),
  totalRows: z.number().int(),
  rowsSaved: z.number().int(),
  rowsFailed: z.number().int(),
  rowsWaiting: z.number().int().describe("Rows not handled yet. If the import is finished, these were not imported."),
  // z.union with z.null(), not .nullable(): some clients refuse a JSON Schema "type" list.
  stoppedReason: z.union([z.string().describe("Why the import stopped early"), z.null().describe("It did not stop early")]),
  failures: z.array(z.object({ row: z.number().int().describe("The line in the CSV, the header being line 1"), reason: z.string() })).describe(`The first ${FAILURES_SHOWN} failed rows.`),
  moreFailures: z.number().int().describe(`Failed rows not listed, beyond the first ${FAILURES_SHOWN}.`),
});
export type ImportStatus = z.infer<typeof importStatusOutput>;

/** The caller's own import (the newest, or the one named), or null if they have no such import. */
export async function importStatus(tx: Tx, tenant: Pick<TenantContext, "orgId" | "userId">, importId: string | undefined): Promise<ImportStatus | null> {
  const found = await tx.query<{ import_id: string; status: ImportStatus["status"]; total_rows: number; stopped_reason: string | null; created_at: string }>(
    `SELECT import_id, status, total_rows, stopped_reason, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
     FROM imports WHERE org_id = $1 AND started_by = $2 AND ($3::uuid IS NULL OR import_id = $3::uuid)
     ORDER BY created_at DESC LIMIT 1`,
    [tenant.orgId, tenant.userId, importId ?? null],
  );
  const row = found.rows[0];
  if (!row) return null;
  const counts = await tx.query<{ saved: string; failed: string }>(
    "SELECT count(*) FILTER (WHERE saved) AS saved, count(*) FILTER (WHERE NOT saved) AS failed FROM import_rows WHERE org_id = $1 AND import_id = $2",
    [tenant.orgId, row.import_id],
  );
  const failures = await tx.query<{ row_number: number; reason: string }>(
    "SELECT row_number, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 AND NOT saved ORDER BY row_number LIMIT $3",
    [tenant.orgId, row.import_id, FAILURES_SHOWN],
  );
  const rowsSaved = Number(counts.rows[0]!.saved);
  const rowsFailed = Number(counts.rows[0]!.failed);
  return {
    importId: row.import_id,
    status: row.status,
    finished: row.status !== "running",
    startedAt: row.created_at,
    totalRows: row.total_rows,
    rowsSaved,
    rowsFailed,
    rowsWaiting: Math.max(0, row.total_rows - rowsSaved - rowsFailed),
    stoppedReason: row.stopped_reason,
    failures: failures.rows.map((f) => ({ row: f.row_number, reason: f.reason })),
    moreFailures: Math.max(0, rowsFailed - failures.rows.length),
  };
}
