import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { overWriteLimit } from "./rate-limit";
import {
  APPROVAL_TIMEOUT,
  APPROVE_ROLES,
  CONFIRM_OVER_MONTHS,
  CONFIRM_TIMEOUT,
  MAX_MONTHS,
  START_ROLES,
  approveReport,
  cancelReport,
  confirmReport,
  describeStatus,
  monthSchema,
  reportStatus,
  reportStatusOutput,
  startReport,
  type StartedReport,
} from "./reports";
import { clientSupportsTasks, createTaskResult } from "./tasks";
import type { TenantContext } from "./tenant";
import { toolError, toolFailure } from "./tool-errors";
import { NEEDS_WRITE } from "./scopes";
import { confirmFirst, confirmationTokenInput, type ConfirmDeps } from "./confirm";
import { WIDGETS } from "./widgets";

// Step 13: the report tools. start_sales_report starts the Workflow and answers at
// once; get_report_status reads how far it has got; approve_report lets an admin
// release the run's final publish step.
// Step 14: generate_sales_report, the same job over any run of months, answered as an
// MCP task when the client supports the Tasks extension (src/tasks.ts), and as a
// plain runId otherwise. confirm_report is the fallback for the confirmation a task
// asks for with input_required. The step 13 tools stay, for clients without Tasks.
// None takes a company or user ID: both come from the verified token.

const startInput = z.strictObject({
  year: z.number().int().min(2000).max(2100).describe("The calendar year to report on, for example 2026."),
  // Step 20: a report can use a large share of the plan's units, so it may be confirmed first (src/billing-meter.ts).
  confirmationToken: confirmationTokenInput,
});
const generateInput = z.strictObject({
  fromMonth: monthSchema.describe("The first month of the report, YYYY-MM, for example 2026-01."),
  toMonth: monthSchema.describe("The last month of the report, YYYY-MM, included, for example 2026-12."),
  confirmationToken: confirmationTokenInput,
});

const runIdInput = z.uuid().describe("The runId (or taskId) the report was started with.");
const statusInput = z.strictObject({ runId: runIdInput.optional().describe("The runId (or taskId) the report was started with. Leave out for your newest report.") });
const approveInput = z.strictObject({ runId: runIdInput, confirmationToken: confirmationTokenInput });
const confirmInput = z.strictObject({
  runId: runIdInput,
  confirmed: z.boolean().describe("The user's own answer: true to run the report, false to cancel it. Never decide this for them."),
});

const startedOutput = z.object({
  runId: z.string().describe("Pass this to get_report_status to follow the report, and to approve_report to publish it."),
  fromMonth: z.string(),
  toMonth: z.string(),
  months: z.number().int(),
  needsConfirmation: z.boolean().describe("True if the report covers more than a year and waits for the user to confirm it (confirm_report)."),
  createdAt: z.string(),
});
const approvedOutput = z.object({
  runId: z.string(),
  alreadyApproved: z.boolean().describe("True if the report was already published, so nothing was sent."),
});
const confirmedOutput = z.object({ runId: z.string(), confirmed: z.boolean() });
const cancelInput = z.strictObject({ runId: runIdInput, confirmationToken: confirmationTokenInput });
const cancelledOutput = z.object({
  runId: z.string(),
  status: z.string().describe("The report's status after the call: cancelled, or the final status it had already reached."),
});

// Starts a new report each time, so not idempotent; it adds a record and changes
// nothing that exists, so not destructive.
const STARTS_JOB = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Approving twice is the same as once: the run publishes at most one time.
const APPROVES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Stops a run for good, but only one the caller can still cancel: cancelling twice
// is the same as once, and nothing finished is ever undone.
const CANCELS = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
// The run waits for one answer; a second answer finds nothing waiting.
const ANSWERS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** What a start says in words, for a client without Tasks. */
function startedText(s: StartedReport): string {
  const first = `Report ${s.runId} for ${s.fromMonth} to ${s.toMonth} (${s.months} months) started.`;
  return s.needsConfirmation
    ? `${first} It covers more than a year, so it waits for the user to confirm: tell them it covers ${s.months} months, ask whether to run it, then call confirm_report with this runId and their answer.`
    : `${first} It is being built now. Call get_report_status with this runId in a few seconds.`;
}

export function registerReportTools(server: McpServer, tenant: TenantContext, deps: ConfirmDeps): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Builds the company's sales report for a run of months (fromMonth to toMonth, both included), in the background: totals by month, and the top products and customers. " +
        "If your client supports MCP tasks it returns a task to follow; otherwise it returns a runId: call get_report_status with it every few seconds and show the user the report once its status is awaiting_approval. " +
        `A report longer than ${CONFIRM_OVER_MONTHS} months first asks the user to confirm (the task asks for input, or call confirm_report with the user's answer). At most ${MAX_MONTHS} months. ` +
        `An admin publishes the finished report with approve_report within ${APPROVAL_TIMEOUT}. Each call starts a new report, so don't repeat a call that returned a runId or task. Any member may start one.`,
      inputSchema: generateInput,
      // No outputSchema: with Tasks the answer is a task handle, not a report. The
      // fallback answer still carries structuredContent for the widget.
      annotations: STARTS_JOB,
      scopeChallenge: NEEDS_WRITE,
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
    },
    async ({ fromMonth, toMonth }, ctx) => {
      const limited = await overWriteLimit(tenant, "generate_sales_report");
      if (limited) return limited;
      if (!START_ROLES.includes(tenant.role)) return toolError("Forbidden (403): your role can't start reports. Nothing was started.");
      try {
        const started = await startReport(tenant, fromMonth, toMonth);
        // The report's row and run exist now, so tasks/get already answers for it.
        // A task handle is a valid tools/call result for a client that declared the
        // Tasks extension, but the SDK's tool types only know CallToolResult.
        if (clientSupportsTasks(ctx)) return createTaskResult(started) as unknown as CallToolResult;
        return { content: [{ type: "text", text: startedText(started) }], structuredContent: started };
      } catch (error) {
        return toolFailure("generate_sales_report", tenant, error);
      }
    },
  );

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Starts building the company's sales report for one calendar year, in the background: totals by month, and the top products and customers. " +
        "It returns a runId straight away; the report takes a little while. Then call get_report_status with the runId until its status is awaiting_approval, and show the user the report. " +
        `An admin must then publish it with approve_report within ${APPROVAL_TIMEOUT}. Each call starts a new report, so don't repeat a call that returned a runId. Any member may start one. ` +
        "For other runs of months, use generate_sales_report.",
      inputSchema: startInput,
      outputSchema: startedOutput,
      annotations: STARTS_JOB,
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ year }) => {
      const limited = await overWriteLimit(tenant, "start_sales_report");
      if (limited) return limited;
      if (!START_ROLES.includes(tenant.role)) return toolError("Forbidden (403): your role can't start reports. Nothing was started.");
      try {
        const started = await startReport(tenant, `${year}-01`, `${year}-12`);
        return { content: [{ type: "text", text: startedText(started) }], structuredContent: started };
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
        "Reports how far one of your sales reports has got: its status, the step it is on (with pages read out of pages to read), any problem and what to do next, and the finished report (monthly totals, top products, top customers) once it is built. " +
        "Use it after start_sales_report or generate_sales_report, again every few seconds while status is queued or building. You see the reports you started; an admin sees all the company's. Leave runId out for the newest one.",
      inputSchema: statusInput,
      outputSchema: reportStatusOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
    },
    async ({ runId }) => {
      try {
        const status = await reportStatus(tenant, runId);
        if (!status) {
          return toolError(
            runId
              ? `No report ${runId} was found for you in your company. Check the runId the report was started with, or leave runId out for your newest report.`
              : "You have no reports yet. Use generate_sales_report to start one.",
          );
        }
        return { content: [{ type: "text", text: describeStatus(status) }], structuredContent: status };
      } catch (error) {
        return toolFailure("get_report_status", tenant, error);
      }
    },
  );

  server.registerTool(
    "confirm_report",
    {
      title: "Confirm or cancel a long sales report",
      description:
        `Passes on the user's answer for a report longer than ${CONFIRM_OVER_MONTHS} months that is waiting for confirmation (get_report_status shows status awaiting_confirmation). ` +
        `Ask the user first, telling them how many months it covers, and send exactly their answer: true runs it, false cancels it. Only the user who started the report can confirm it, within ${CONFIRM_TIMEOUT}. ` +
        "Clients that support MCP tasks get the same question as a form instead.",
      inputSchema: confirmInput,
      outputSchema: confirmedOutput,
      annotations: ANSWERS,
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ runId, confirmed }) => {
      const limited = await overWriteLimit(tenant, "confirm_report");
      if (limited) return limited;
      try {
        const result = await confirmReport(tenant, runId, confirmed);
        const text = confirmed
          ? `Confirmed: report ${runId} now checks the user is still a member and starts reading orders. Call get_report_status in a few seconds.`
          : `Cancelled at the user's request: report ${runId} will not be built. Call get_report_status to see it cancelled.`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return toolFailure("confirm_report", tenant, error);
      }
    },
  );

  server.registerTool(
    "cancel_sales_report",
    {
      title: "Cancel a sales report that is still running",
      description:
        "Stops one of the user's sales reports that is still starting, reading orders or waiting for confirmation, and marks it cancelled: its run is terminated, so it is never saved or published. " +
        "Use it only when the user asks to stop a report. A report that is already ready, published or finished is left as it is. The user who started it, or an admin of the company, can cancel it. " +
        "Clients that support MCP tasks can cancel the task instead (tasks/cancel), which does the same.",
      inputSchema: cancelInput,
      outputSchema: cancelledOutput,
      annotations: CANCELS,
      scopeChallenge: NEEDS_WRITE,
    },
    async (input, ctx) => {
      const { runId } = input;
      // Step 16: a cancelled run can't be resumed, so the user confirms.
      const unconfirmed = await confirmFirst({
        ...deps, tenant, ctx, tool: "cancel_sales_report", args: input,
        summary: `This stops sales report ${runId} for good: it will not be built or published, and it can't be resumed.`,
        typeToConfirm: "CANCEL",
      });
      if (unconfirmed) return unconfirmed;
      // Counted only once the user has confirmed: asking changes nothing.
      const limited = await overWriteLimit(tenant, "cancel_sales_report");
      if (limited) return limited;
      try {
        const status = await cancelReport(tenant, runId);
        const text =
          status === "cancelled"
            ? `Report ${runId} is cancelled: its run was stopped, so it will not be built or published.`
            : `Report ${runId} could not be cancelled because it is already ${status}. Nothing was changed. Call get_report_status to see it.`;
        return { content: [{ type: "text", text }], structuredContent: { runId, status } };
      } catch (error) {
        return toolFailure("cancel_sales_report", tenant, error);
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
      scopeChallenge: NEEDS_WRITE,
    },
    async (input, ctx) => {
      const { runId } = input;
      if (!APPROVE_ROLES.includes(tenant.role)) {
        return toolError(`Forbidden (403): only admins of your Stockroom company can approve reports, and your role is ${tenant.role}. Nothing was approved. Ask an admin of your company.`);
      }
      // Step 16: publishing can't be undone, so the admin confirms.
      const unconfirmed = await confirmFirst({
        ...deps, tenant, ctx, tool: "approve_report", args: input,
        summary: `This publishes sales report ${runId} for your company. Once published it can't be taken back.`,
        typeToConfirm: "PUBLISH",
      });
      if (unconfirmed) return unconfirmed;
      // Counted only once the user has confirmed: asking changes nothing.
      const limited = await overWriteLimit(tenant, "approve_report");
      if (limited) return limited;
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
