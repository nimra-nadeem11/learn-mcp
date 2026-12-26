import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { overWriteLimit } from "./rate-limit";
import { APPROVAL_TIMEOUT, APPROVE_ROLES, START_ROLES, approveReport, reportStatus, reportStatusOutput, startReport, type ReportStatus } from "./reports";
import type { TenantContext } from "./tenant";
import { toolError, toolFailure } from "./tool-errors";

// Step 13: the three tools of a year-end report. start_sales_report starts the
// Workflow and answers at once; get_report_status reads how far it has got;
// approve_report lets an admin release the run's final publish step. None takes a
// company or user ID: both come from the verified token.

const startInput = z.strictObject({
  year: z.number().int().min(2000).max(2100).describe("The calendar year to report on, for example 2026."),
});

const runIdInput = z.uuid().describe("The runId that start_sales_report returned.");
const statusInput = z.strictObject({ runId: runIdInput.optional().describe("The runId that start_sales_report returned. Leave out for the company's newest report.") });
const approveInput = z.strictObject({ runId: runIdInput });

const startedOutput = z.object({
  runId: z.string().describe("Pass this to get_report_status to follow the report, and to approve_report to publish it."),
  year: z.number().int(),
});
const approvedOutput = z.object({
  runId: z.string(),
  alreadyApproved: z.boolean().describe("True if the report was already published, so nothing was sent."),
});

// Starts a new report each time, so not idempotent; it adds a record and changes
// nothing that exists, so not destructive.
const STARTS_JOB = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Approving twice is the same as once: the run publishes at most one time.
const APPROVES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** The status in a few lines, for the text next to the structured result. */
function describeStatus(s: ReportStatus): string {
  const lines = [`Report ${s.runId} for ${s.year}: ${s.status} (${s.stage}).`];
  if (s.problem) lines.push(s.problem);
  if (s.report) {
    // The whole (small) report in the text too: some clients show the model only the
    // text, and without it the model goes and asks other tools for the same figures.
    const money = (n: number) => `${n.toLocaleString("en-US")} PKR`;
    lines.push(`${s.report.totalOrders} orders, ${money(s.report.totalRevenuePkr)} in ${s.year}.`);
    lines.push(`By month: ${s.report.months.map((m) => `${m.month} ${m.orders} orders ${money(m.revenuePkr)}`).join("; ")}.`);
    lines.push(`Top products: ${s.report.topProducts.slice(0, 5).map((p) => `${p.product} ${p.units} units ${money(p.revenuePkr)}`).join("; ")}.`);
    lines.push(`Top customers: ${s.report.topCustomers.slice(0, 5).map((c) => `${c.customer} ${c.orders} orders ${money(c.revenuePkr)}`).join("; ")}.`);
  }
  lines.push(`Next: ${s.nextStep}`);
  return lines.join("\n");
}

export function registerReportTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Starts building the company's sales report for one calendar year, in the background: totals by month, and the top products and customers. " +
        "It returns a runId straight away; the report takes a little while. Then call get_report_status with the runId until its status is awaiting_approval, and show the user the report. " +
        `An admin must then publish it with approve_report within ${APPROVAL_TIMEOUT}. Each call starts a new report, so don't repeat a call that returned a runId. Any member may start one.`,
      inputSchema: startInput,
      outputSchema: startedOutput,
      annotations: STARTS_JOB,
    },
    async ({ year }) => {
      const limited = await overWriteLimit(tenant, "start_sales_report");
      if (limited) return limited;
      if (!START_ROLES.includes(tenant.role)) return toolError("Forbidden (403): your role can't start reports. Nothing was started.");
      try {
        const started = await startReport(tenant, year);
        return {
          content: [{ type: "text", text: `Report ${started.runId} for ${year} started. It is being built now. Call get_report_status with this runId in a few seconds.` }],
          structuredContent: started,
        };
      } catch (error) {
        return toolFailure("start_sales_report", tenant, error);
      }
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Reports how far one of the company's year-end sales reports has got: its status, the step it is on, any problem and what to do next, and the finished report (monthly totals, top products, top customers) once it is built. " +
        "Use it after start_sales_report, again every few seconds while status is queued or building. Only your own company's reports are visible. Leave runId out for the newest one.",
      inputSchema: statusInput,
      outputSchema: reportStatusOutput,
      annotations: READ_ONLY,
    },
    async ({ runId }) => {
      try {
        const status = await reportStatus(tenant, runId);
        if (!status) {
          return toolError(
            runId
              ? `No report ${runId} was found in your company. Check the runId that start_sales_report returned, or leave runId out for the newest report.`
              : "Your company has no reports yet. Use start_sales_report to start one.",
          );
        }
        return { content: [{ type: "text", text: describeStatus(status) }], structuredContent: status };
      } catch (error) {
        return toolFailure("get_report_status", tenant, error);
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve and publish a sales report",
      description:
        "Approves one of the company's finished sales reports, so its run publishes it. Use it only when an admin of the company says to publish, after get_report_status shows status awaiting_approval. " +
        "Right before publishing, Stockroom checks again that the approver is still an admin and the starter still a member; then call get_report_status to see it published (or why not). Admins only.",
      inputSchema: approveInput,
      outputSchema: approvedOutput,
      annotations: APPROVES,
    },
    async ({ runId }) => {
      const limited = await overWriteLimit(tenant, "approve_report");
      if (limited) return limited;
      if (!APPROVE_ROLES.includes(tenant.role)) {
        return toolError(`Forbidden (403): only admins of your Stockroom company can approve reports, and your role is ${tenant.role}. Nothing was approved. Ask an admin of your company.`);
      }
      try {
        const result = await approveReport(tenant, runId);
        const text = result.alreadyApproved
          ? `Report ${runId} is already published. Nothing more was sent.`
          : `Approval sent for report ${runId}. Its run now checks your rights once more and publishes it. Call get_report_status with this runId in a few seconds.`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("approve_report", tenant, error);
      }
    },
  );
}
