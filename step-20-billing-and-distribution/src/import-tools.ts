import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CSV_HEADER, CSV_MAX_CHARS, IMPORT_MAX_ROWS, IMPORT_ROLES, importStatus, importStatusOutput, startImport, type ImportStatus } from "./imports";
import { overWriteLimit } from "./rate-limit";
import { forTenant } from "./router";
import type { TenantContext } from "./tenant";
import { toolError, toolFailure } from "./tool-errors";
import { confirmationTokenInput } from "./confirm";
import { quoted, withDataNotice } from "./untrusted";
import { NEEDS_WRITE } from "./scopes";

// Step 12: the two tools of a bulk import. bulk_import_orders hands the rows to the
// queue and answers at once; get_import_status reads how far the consumer has got.
// Neither takes a company or user ID: both come from the verified token.

const bulkImportInput = z.strictObject({
  csv: z
    .string()
    .min(1)
    .max(CSV_MAX_CHARS)
    .describe(
      `The orders as CSV text: first the header ${CSV_HEADER.join(",")}, then one order per line, for example 2026-12-01,Rehman Traders,Black Tea 950g,5. ` +
        `The date is YYYY-MM-DD, or empty for today. Names must match the company's customer list and catalog. At most ${IMPORT_MAX_ROWS} rows and ${CSV_MAX_CHARS.toLocaleString("en-US")} characters.`,
    ),
  // Step 20: a big import can use a large share of the plan's units, so it may be confirmed first (src/billing-meter.ts).
  confirmationToken: confirmationTokenInput,
});

const statusInput = z.strictObject({
  importId: z.uuid().optional().describe("The importId that bulk_import_orders returned. Leave out for the user's newest import."),
});

const startedOutput = z.object({
  importId: z.string().describe("Pass this to get_import_status to follow the import."),
  totalRows: z.number().int().describe("Rows queued for import, not counting the header."),
  batches: z.number().int().describe("Queue messages the rows were split into, 50 rows each."),
});

// It adds orders and changes or deletes nothing, so it isn't destructive. Calling it
// twice imports the CSV twice, so it isn't idempotent: a client shouldn't repeat it.
const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** The status in a few lines, for the text next to the structured result. */
function describeStatus(s: ImportStatus): string {
  const state = s.status === "running" ? `still running: ${s.rowsWaiting} row(s) to go. Check again in a few seconds` : s.status === "done" ? "finished" : `stopped (${s.status}): ${s.stoppedReason}`;
  const lines = [`Import ${s.importId}: ${state}.`, `${s.rowsSaved} of ${s.totalRows} row(s) saved, ${s.rowsFailed} failed.`];
  // Step 16: a failure reason can quote the CSV row (a customer or product name from
  // another system), so it is quoted and the answer carries the data notice.
  for (const f of s.failures) lines.push(`- line ${f.row}: ${quoted(f.reason)}`);
  if (s.moreFailures > 0) lines.push(`- and ${s.moreFailures} more failed row(s).`);
  if (s.stoppedReason) lines.push(`Stopped because: ${quoted(s.stoppedReason)}`);
  return s.failures.length > 0 || s.stoppedReason ? withDataNotice(lines.join("\n")) : lines.join("\n");
}

export function registerImportTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV",
      description:
        "Imports many orders at once from CSV text, in the background. Use this when the user pastes or attaches a list of orders, for example an export from their old system. " +
        "It checks the header and size, queues the rows and returns an importId straight away; the orders are saved over the next seconds. Then call get_import_status with the importId until finished is true, and tell the user how many rows were saved and which failed and why. " +
        "Each row is one order of one product. Calling it again imports the rows again, so don't repeat a call that returned an importId. Admins only.",
      inputSchema: bulkImportInput,
      outputSchema: startedOutput,
      annotations: ADDS_DATA,
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ csv }) => {
      const limited = await overWriteLimit(tenant, "bulk_import_orders");
      if (limited) return limited;
      if (!IMPORT_ROLES.includes(tenant.role)) {
        return toolError(`Forbidden (403): only admins of your Stockroom company can import orders, and your role is ${tenant.role}. Nothing was imported. Ask an admin of your company.`);
      }
      try {
        const started = await startImport(tenant, csv);
        return {
          content: [
            {
              type: "text",
              text: `Import ${started.importId} started: ${started.totalRows} row(s) queued in ${started.batches} batch(es). Nothing is saved yet. Call get_import_status with this importId in a few seconds to see rows saved and failed.`,
            },
          ],
          structuredContent: started,
        };
      } catch (error) {
        return toolFailure("bulk_import_orders", tenant, error);
      }
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Reports how far one of the user's bulk imports has got: rows saved, rows failed with the line number and reason, rows still waiting, and whether it is finished. " +
        "Use it after bulk_import_orders, again every few seconds while finished is false. Only the user's own imports are visible. Leave importId out for their newest import. Call it every time the user asks; don't answer from earlier messages, because the import may have moved on since.",
      inputSchema: statusInput,
      outputSchema: importStatusOutput,
      annotations: READ_ONLY,
    },
    async ({ importId }) => {
      try {
        const status = await forTenant(tenant, (tx) => importStatus(tx, tenant, importId));
        if (!status) {
          return toolError(
            importId
              ? `No import ${importId} was found among your imports. Check the importId that bulk_import_orders returned, or leave importId out for your newest import.`
              : "You have no imports yet. Use bulk_import_orders to start one.",
          );
        }
        return { content: [{ type: "text", text: describeStatus(status) }], structuredContent: status };
      } catch (error) {
        return toolFailure("get_import_status", tenant, error);
      }
    },
  );
}
