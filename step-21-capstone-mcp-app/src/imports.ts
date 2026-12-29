import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Tx } from "./db";
import { recordMovement } from "./inventory";
import { forTenant, resolveRoute } from "./router";
import { currentRole, tenantEnvelope, tenantEnvelopeSchema, type Role, type TenantContext } from "./tenant";
import { RecoverableError } from "./tool-errors";
import { withSpan } from "./tracing";

// Extra: CSV imports in the background, with Cloudflare Queues (NOTES.md).
//
// A distributor counts its warehouse once a month and gets new price lists from its
// suppliers, each a spreadsheet of hundreds of rows. import_stock_csv (the PRODUCER)
// checks the CSV, records the import in Neon, splits the rows into batches of 50 and
// puts each batch on the stock-imports queue, then answers at once. The Worker's
// queue() handler (the CONSUMER) applies the rows later, a few messages at a time.
//
//   stock_count  sku,counted     sets each product's quantity on hand (a 'count' movement)
//   price_list   sku,unit_cost   sets each product's buying price
//
// A queue delivers each message AT LEAST once, so a batch can arrive twice. Every
// write is keyed by the import ID and the CSV row number, so a second delivery finds
// its rows done and skips them.

/** The most a CSV may hold. It travels inside the tool call, through the model's context. */
export const CSV_MAX_CHARS = 100_000;
export const IMPORT_MAX_ROWS = 2000;
/** Rows per queue message. 2000 rows make at most 40 messages, well under sendBatch's 100. */
export const BATCH_ROWS = 50;
/** Who may import. A count or a price list changes many products at once, so managers only. */
export const IMPORT_ROLES: readonly Role[] = ["admin"];

export const IMPORT_KINDS = ["stock_count", "price_list"] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];
export const CSV_HEADERS: Record<ImportKind, readonly [string, string]> = {
  stock_count: ["sku", "counted"],
  price_list: ["sku", "unit_cost"],
};

// ------------------------------------------------------------------ the message

/** One queue message: a batch of raw CSV rows, and who the work is for. */
export const importMessageSchema = z.strictObject({
  // The tenant envelope: the company, the user and the request that started the
  // import. It says who the work is for, not that they may still do it.
  tenant: tenantEnvelopeSchema,
  importId: z.uuid(),
  kind: z.enum(IMPORT_KINDS),
  batch: z.number().int().min(1).max(IMPORT_MAX_ROWS / BATCH_ROWS),
  rows: z
    .array(
      z.strictObject({
        // The row's line in the CSV, the header being line 1.
        row: z.number().int().min(2).max(IMPORT_MAX_ROWS + 1),
        fields: z.array(z.string().max(200)).max(10),
      }),
    )
    .min(1)
    .max(BATCH_ROWS),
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
export async function startImport(tenant: TenantContext, kind: ImportKind, csv: string): Promise<StartedImport> {
  const records = parseCsv(csv);
  const header = records.shift();
  const expected = CSV_HEADERS[kind].join(",");
  const example = kind === "stock_count" ? "TEA-950,42" : "TEA-950,14800";
  if (!header || header.fields.map((f) => f.toLowerCase()).join(",") !== expected) {
    throw new RecoverableError(
      `For a ${kind.replace("_", " ")}, the first line must be the header ${expected}, so nothing was imported. Put that header first, then one product per line, for example: ${example}.`,
    );
  }
  if (records.length === 0) throw new RecoverableError("The CSV has a header but no rows, so nothing was imported. Add one product per line under the header.");
  if (records.length > IMPORT_MAX_ROWS) {
    throw new RecoverableError(`The CSV has ${records.length} rows; the most one import takes is ${IMPORT_MAX_ROWS}. Nothing was imported. Split it into imports of ${IMPORT_MAX_ROWS} rows or fewer.`);
  }
  const lastLine = records[records.length - 1]!.line;
  if (lastLine > IMPORT_MAX_ROWS + 1) {
    throw new RecoverableError(`The CSV runs to line ${lastLine}; with its blank lines it must end by line ${IMPORT_MAX_ROWS + 1}. Nothing was imported. Remove the blank lines and try again.`);
  }

  const importId = crypto.randomUUID();
  await forTenant(tenant, (tx) =>
    tx.query("INSERT INTO stock_imports (org_id, import_id, kind, started_by, total_rows) VALUES ($1, $2, $3, $4, $5)", [tenant.orgId, importId, kind, tenant.userId, records.length]),
  );

  const messages: { body: ImportMessage }[] = [];
  for (let i = 0; i < records.length; i += BATCH_ROWS) {
    messages.push({
      body: {
        tenant: tenantEnvelope(tenant),
        importId,
        kind,
        batch: messages.length + 1,
        rows: records.slice(i, i + BATCH_ROWS).map((r) => ({ row: r.line, fields: r.fields })),
      },
    });
  }
  try {
    // One call for every batch: at most 40 messages, under sendBatch's limits.
    await withSpan("queue.send", { "queue.name": IMPORTS_QUEUE, "queue.messages": messages.length, "stockroom.org_id": tenant.orgId }, () =>
      env.STOCK_IMPORTS.sendBatch(messages),
    );
  } catch (error) {
    // The import is recorded but nothing is queued, so it would never finish. Mark it
    // failed, so get_import_status tells the truth, and say plainly to try again.
    console.error(JSON.stringify({ event: "import_queue_send_failed", requestId: tenant.requestId, orgId: tenant.orgId, importId, error: (error as Error).name }));
    await forTenant(tenant, (tx) =>
      tx.query("UPDATE stock_imports SET status = 'failed', stopped_reason = $3, finished_at = now() WHERE org_id = $1 AND import_id = $2", [
        tenant.orgId,
        importId,
        "The batches could not be queued, so nothing was imported.",
      ]),
    );
    throw new RecoverableError("Stockroom couldn't queue the import just now, so nothing was imported. Wait a few seconds and call import_stock_csv again with the same CSV.");
  }
  return { importId, totalRows: records.length, batches: messages.length };
}

// ------------------------------------------------------------------ the consumer

const skuField = z
  .string()
  .transform((s) => s.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9-]{1,29}$/, { error: "the SKU must be 2 to 30 letters, digits or dashes" }));
const countedField = z
  .string()
  .regex(/^\d{1,6}$/, { error: "counted must be a whole number from 0 to 999999" })
  .transform(Number);
const costField = z
  .string()
  .regex(/^\d{1,10}(\.\d{1,2})?$/, { error: "unit_cost must be a price in PKR such as 14800 or 95.50" })
  .transform(Number)
  .pipe(z.number().positive({ error: "unit_cost must be more than 0" }));

type CheckedRow = { ok: true; sku: string; value: number } | { ok: false; reason: string };

/** Turns a row's fields into a SKU and a number, or a short reason it can't be saved. */
function checkRow(kind: ImportKind, fields: string[]): CheckedRow {
  const header = CSV_HEADERS[kind];
  if (fields.length !== header.length) {
    return { ok: false, reason: `The row has ${fields.length} columns; it needs ${header.length}: ${header.join(", ")}.` };
  }
  const sku = skuField.safeParse(fields[0]);
  if (!sku.success) return { ok: false, reason: `Not saved: ${sku.error.issues[0]?.message ?? "the SKU is not valid"}.` };
  const value = (kind === "stock_count" ? countedField : costField).safeParse(fields[1]);
  if (!value.success) return { ok: false, reason: `Not saved: ${value.error.issues[0]?.message ?? "the number is not valid"}.` };
  return { ok: true, sku: sku.data, value: value.data };
}

/** Applies one checked row. A wrong SKU is a RecoverableError, reported for that row. */
async function applyRow(tx: Tx, orgId: string, userId: string, body: ImportMessage, row: number, checked: { sku: string; value: number }): Promise<void> {
  if (body.kind === "stock_count") {
    await recordMovement(tx, orgId, userId, { sku: checked.sku, kind: "count", quantity: checked.value, note: `Stock count import, line ${row}` }, { importId: body.importId, row });
    return;
  }
  const { rowCount } = await tx.query("UPDATE products SET unit_cost = $3 WHERE org_id = $1 AND sku = $2 AND active", [orgId, checked.sku, checked.value]);
  if (!rowCount) throw new RecoverableError(`No product with SKU ${checked.sku} in your company.`);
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
    `UPDATE stock_imports SET status = 'done', finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status = 'running'
       AND (SELECT count(*) FROM stock_import_rows r WHERE r.org_id = $1 AND r.import_id = $2) >= total_rows`,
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
  const { rows } = await tx.query<{ started_by: string; status: string }>("SELECT started_by, status FROM stock_imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE", [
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
 * One message from the stock-imports queue. It returns normally when the message is
 * finished with (saved, reported, refused or dropped), and throws only for a failure
 * worth retrying: Neon, Hyperdrive or D1 not answering.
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

  // The user's role RIGHT NOW: they may have been removed or demoted since they
  // started the import, and the role they had then counts for nothing.
  const route = await resolveRoute(orgId);
  const role = await currentRole(env.DB, userId, orgId);

  await forTenant({ orgId, database: route.database }, async (tx) => {
    const status = await lockImport(tx, body);
    if (status !== "running") return; // dropped, refused, failed or already done

    if (!role || !IMPORT_ROLES.includes(role)) {
      const reason = role
        ? "Stopped: the user who started this import is no longer a manager of the company, so the remaining rows were not imported."
        : "Stopped: the user who started this import is no longer a member of the company, so the remaining rows were not imported.";
      await tx.query("UPDATE stock_imports SET status = 'refused', stopped_reason = $3, finished_at = now() WHERE org_id = $1 AND import_id = $2", [orgId, body.importId, reason]);
      logImport("import_refused", body, { role: role ?? "none" });
      return;
    }

    // Rows a previous delivery of this message already finished.
    const done = await tx.query<{ row_number: number }>("SELECT row_number FROM stock_import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])", [
      orgId,
      body.importId,
      body.rows.map((r) => r.row),
    ]);
    const finished = new Set(done.rows.map((r) => r.row_number));

    for (const { row, fields } of body.rows) {
      if (finished.has(row)) continue;
      const checked = checkRow(body.kind, fields);
      if (!checked.ok) {
        await tx.query("INSERT INTO stock_import_rows (org_id, import_id, row_number, saved, reason) VALUES ($1, $2, $3, false, $4)", [orgId, body.importId, row, checked.reason]);
        continue;
      }
      // A savepoint per row: a row that fails takes back only its own writes, and the
      // rows before it in this batch stay saved.
      await tx.query("SAVEPOINT import_row");
      try {
        await applyRow(tx, orgId, userId, body, row, checked);
        await tx.query("INSERT INTO stock_import_rows (org_id, import_id, row_number, saved) VALUES ($1, $2, $3, true)", [orgId, body.importId, row]);
        await tx.query("RELEASE SAVEPOINT import_row");
      } catch (error) {
        // A row the user can fix (an unknown SKU) is reported and the import goes on.
        // Anything else is ours: throw, so the whole message is rolled back and
        // retried, and the retry skips nothing it shouldn't.
        if (!(error instanceof RecoverableError)) throw error;
        await tx.query("ROLLBACK TO SAVEPOINT import_row");
        await tx.query("INSERT INTO stock_import_rows (org_id, import_id, row_number, saved, reason) VALUES ($1, $2, $3, false, $4)", [orgId, body.importId, row, shortReason(error.message)]);
      }
    }
    await finishIfComplete(tx, orgId, body.importId);
  });
}

export const OUT_OF_RETRIES = "Not saved: the server failed to process this row's batch after several tries. Import this row again later.";

/**
 * One message from the dead-letter queue: a batch that ran out of retries. Its rows
 * that aren't done yet are marked failed, so the import still finishes instead of
 * waiting for ever. It changes no stock or prices, only the report.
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
      `INSERT INTO stock_import_rows (org_id, import_id, row_number, saved, reason)
       SELECT $1, $2, r, false, $4 FROM unnest($3::int[]) AS r
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [body.tenant.orgId, body.importId, body.rows.map((r) => r.row), OUT_OF_RETRIES],
    );
    logImport("import_batch_dead_lettered", body);
    await finishIfComplete(tx, body.tenant.orgId, body.importId);
  });
}

export const IMPORTS_QUEUE = "learn-mcp-step-21-stock-imports";
export const IMPORTS_DLQ = "learn-mcp-step-21-stock-imports-dlq";

/**
 * The Worker's queue() handler. Each message is acked once it is finished with, or
 * retried on its own (30 seconds later, as cloudflare.config.ts says) when Neon,
 * Hyperdrive or D1 didn't answer. One bad message never holds up the others.
 */
export async function consumeQueue(batch: MessageBatch<unknown>): Promise<void> {
  // Matched by the end of the name: staging adds "-staging" to every queue name (step 18).
  const handle = batch.queue.endsWith("-stock-imports-dlq") ? deadLetterBatch : importBatch;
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
  kind: z.enum(IMPORT_KINDS),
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
  const found = await tx.query<{ import_id: string; kind: ImportKind; status: ImportStatus["status"]; total_rows: number; stopped_reason: string | null; created_at: string }>(
    `SELECT import_id, kind, status, total_rows, stopped_reason, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
     FROM stock_imports WHERE org_id = $1 AND started_by = $2 AND ($3::uuid IS NULL OR import_id = $3::uuid)
     ORDER BY created_at DESC LIMIT 1`,
    [tenant.orgId, tenant.userId, importId ?? null],
  );
  const row = found.rows[0];
  if (!row) return null;
  const counts = await tx.query<{ saved: string; failed: string }>(
    "SELECT count(*) FILTER (WHERE saved) AS saved, count(*) FILTER (WHERE NOT saved) AS failed FROM stock_import_rows WHERE org_id = $1 AND import_id = $2",
    [tenant.orgId, row.import_id],
  );
  const failures = await tx.query<{ row_number: number; reason: string }>(
    "SELECT row_number, reason FROM stock_import_rows WHERE org_id = $1 AND import_id = $2 AND NOT saved ORDER BY row_number LIMIT $3",
    [tenant.orgId, row.import_id, FAILURES_SHOWN],
  );
  const rowsSaved = Number(counts.rows[0]!.saved);
  const rowsFailed = Number(counts.rows[0]!.failed);
  return {
    importId: row.import_id,
    kind: row.kind,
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
