import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CSV_HEADERS, CSV_MAX_CHARS, IMPORT_KINDS, IMPORT_MAX_ROWS, importStatus, importStatusOutput, startImport, type ImportStatus } from "./imports";
import { overWriteLimit } from "./rate-limit";
import { forTenant } from "./router";
import type { TenantContext } from "./tenant";
import { managersOnly, toolError, toolFailure } from "./tool-errors";
import { quoted, withDataNotice } from "./untrusted";
import { NEEDS_WRITE } from "./scopes";
import { confirmFirst, confirmationTokenInput, type ConfirmDeps } from "./confirm";

// Extra: the two tools of a CSV import. import_stock_csv hands the rows to the queue
// and answers at once; get_import_status reads how far the consumer has got. Neither
// takes a company or user ID: both come from the verified token.

const importInput = z.strictObject({
  kind: z
    .enum(IMPORT_KINDS)
    .describe(
      `What the CSV is. stock_count: the shelf count, header ${CSV_HEADERS.stock_count.join(",")}, which SETS each product's quantity on hand to the number counted. ` +
        `price_list: a supplier's new prices, header ${CSV_HEADERS.price_list.join(",")}, which SETS each product's buying price in PKR.`,
    ),
  csv: z
    .string()
    .min(1)
    .max(CSV_MAX_CHARS)
    .describe(
      `The CSV text: the header line, then one product per line, for example TEA-950,42. SKUs must be the company's own (list_products shows them). ` +
        `At most ${IMPORT_MAX_ROWS} rows and ${CSV_MAX_CHARS.toLocaleString("en-US")} characters.`,
    ),
  confirmationToken: confirmationTokenInput,
});

const statusInput = z.strictObject({
  importId: z.uuid().optional().describe("The importId that import_stock_csv returned. Leave out for the user's newest import."),
});

const startedOutput = z.object({
  importId: z.string().describe("Pass this to get_import_status to follow the import."),
  totalRows: z.number().int().describe("Rows queued for import, not counting the header."),
  batches: z.number().int().describe("Queue messages the rows were split into, 50 rows each."),
});

// It replaces quantities or prices that were there, so a client should ask first.
// Running the same count twice leaves the same quantities, but a price list run
// after a newer one would undo it, so it is not marked idempotent.
const REPLACES_DATA = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** The status in a few lines, for the text next to the structured result. */
function describeStatus(s: ImportStatus): string {
  const state = s.status === "running" ? `still running: ${s.rowsWaiting} row(s) to go. Check again in a few seconds` : s.status === "done" ? "finished" : `stopped (${s.status})`;
  const lines = [`${s.kind.replace("_", " ")} import ${s.importId}: ${state}.`, `${s.rowsSaved} of ${s.totalRows} row(s) saved, ${s.rowsFailed} failed.`];
  // A failure reason can quote the CSV (a SKU from another system), so it is quoted
  // and the answer carries the data notice.
  for (const f of s.failures) lines.push(`- line ${f.row}: ${quoted(f.reason)}`);
  if (s.moreFailures > 0) lines.push(`- and ${s.moreFailures} more failed row(s).`);
  if (s.stoppedReason) lines.push(`Stopped because: ${quoted(s.stoppedReason)}`);
  return s.failures.length > 0 || s.stoppedReason ? withDataNotice(lines.join("\n")) : lines.join("\n");
}

export function registerImportTools(server: McpServer, tenant: TenantContext, deps: ConfirmDeps): void {
  server.registerTool(
    "import_stock_csv",
    {
      title: "Import a stock count or price list (CSV)",
      description:
        "Imports a stock count or a supplier price list from CSV text, in the background. Use this when a manager pastes or attaches a spreadsheet or CSV of counted quantities or new buying prices, even a short one. Send the CSV exactly as given, unknown SKUs included: the import reports each bad row with its reason, so don't remove rows or create products first. " +
        "It checks the header and size, queues the rows and returns an importId straight away; the rows are applied over the next seconds. Then call get_import_status with the importId until finished is true, and tell the user how many rows were saved and which failed and why. " +
        "A stock count SETS each product's quantity on hand to the counted number; a price list SETS its buying price (purchase orders already created keep their prices). Confirm with the user that the file is the right one first. Managers only. Don't repeat a call that returned an importId.",
      inputSchema: importInput,
      outputSchema: startedOutput,
      annotations: REPLACES_DATA,
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ kind, csv, confirmationToken }, ctx) => {
      const refused = managersOnly(tenant, "import stock counts or price lists");
      if (refused) return refused;
      // It overwrites many quantities or prices at once, so the user confirms first.
      const rows = Math.max(0, csv.trim().split(/\r?\n/).length - 1);
      const unconfirmed = await confirmFirst({
        ...deps, tenant, ctx, tool: "import_stock_csv", args: { kind, csv, confirmationToken },
        summary: kind === "stock_count"
          ? `This sets the quantity on hand of up to ${rows} product(s) to the counted numbers in the CSV, for everyone in your company.`
          : `This sets the buying price of up to ${rows} product(s) to the prices in the CSV. Purchase orders already created keep their prices.`,
        typeToConfirm: "IMPORT",
      });
      if (unconfirmed) return unconfirmed;
      // Counted only once the user has confirmed: asking changes nothing.
      const limited = await overWriteLimit(tenant, "import_stock_csv");
      if (limited) return limited;
      try {
        const started = await startImport(tenant, kind, csv);
        return {
          content: [
            {
              type: "text",
              text: `Import ${started.importId} started: ${started.totalRows} row(s) queued in ${started.batches} batch(es). Nothing is changed yet. Call get_import_status with this importId in a few seconds to see rows saved and failed.`,
            },
          ],
          structuredContent: started,
        };
      } catch (error) {
        return toolFailure("import_stock_csv", tenant, error);
      }
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check a CSV import",
      description:
        "Reports how far one of the user's CSV imports has got: rows saved, rows failed with the line number and reason, rows still waiting, and whether it is finished. " +
        "Use it after import_stock_csv, again every few seconds while finished is false. Only the user's own imports are visible. Leave importId out for their newest import. Call it every time the user asks; don't answer from earlier messages, because the import may have moved on since.",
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
              ? `No import ${importId} was found among your imports. Check the importId that import_stock_csv returned, or leave importId out for your newest import.`
              : "You have no imports yet. A manager can start one with import_stock_csv.",
          );
        }
        return { content: [{ type: "text", text: describeStatus(status) }], structuredContent: status };
      } catch (error) {
        return toolFailure("get_import_status", tenant, error);
      }
    },
  );
}
