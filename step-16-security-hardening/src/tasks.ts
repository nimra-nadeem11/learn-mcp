import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { cancelReport, confirmReport, describeStatus, ReportNotFoundError, reportStatus, type ReportStatus, type StartedReport } from "./reports";
import type { TenantContext } from "./tenant";
import { requireWrite } from "./scopes";
import { RecoverableError } from "./tool-errors";

// Step 14: the MCP Tasks extension (io.modelcontextprotocol/tasks), in front of
// step 13's report Workflow.
//
// A client that declares the extension on a tools/call of generate_sales_report gets
// a task handle back at once (CreateTaskResult) instead of the report. The handle's
// taskId IS the Workflow instance ID (and the report's run_id), so ANY copy of this
// stateless Worker can answer for it: nothing about a task lives in memory. The
// client then uses:
//   tasks/get     -> the task's status, built fresh from the report's Neon row and
//                    its Workflow instance; the report itself once it is built;
//   tasks/update  -> the starter's answer to the confirmation form (input_required);
//   tasks/cancel  -> terminates the Workflow run.
// There is no tasks/list and no tasks/result in this version of the extension.
//
// The SDK (2.4.0) has no Tasks runtime, so this file registers the three methods
// with their own Zod schemas, the way the SDK's own skills extension does.
//
// Who may do what (book lesson 18.12): a task of another company, or another
// member's task, gets EXACTLY the same "not found" as one that doesn't exist.
// tasks/get and tasks/cancel: the starter or an admin. tasks/update: the starter.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** How often a client should poll tasks/get. Reports take seconds to minutes. */
export const POLL_INTERVAL_MS = 5_000;
/** How long the task handle stays useful: two days covers the one-day confirmation wait. */
export const TASK_TTL_MS = 2 * 24 * 60 * 60 * 1000;

/** The key of the confirmation form in inputRequests. Unique per task, as the extension requires. */
export const confirmKey = (taskId: string) => `confirm-${taskId}`;

/** Did this request's client declare the Tasks extension? (Each 2026-07-28 request carries its capabilities.) */
export function clientSupportsTasks(ctx: Pick<ServerContext, "mcpReq">): boolean {
  // The envelope is keyed by the spec's meta keys; its TypeScript type is opaque.
  const envelope = (ctx.mcpReq as { envelope?: Record<string, unknown> }).envelope;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return capabilities?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/** The answer for a tool call when the client supports Tasks: a handle, at once. */
export function createTaskResult(started: StartedReport) {
  return {
    resultType: "task" as const,
    taskId: started.runId,
    status: "working" as const,
    statusMessage: started.needsConfirmation
      ? `Starting a ${started.months}-month report (${started.fromMonth} to ${started.toMonth}). It covers more than a year, so the user will be asked to confirm it first.`
      : `Starting the report for ${started.fromMonth} to ${started.toMonth}.`,
    createdAt: started.createdAt,
    lastUpdatedAt: started.createdAt,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

type TaskStatusName = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** The report's status as the task's status. One mapping, used by every tasks/get. */
export function taskStatusOf(s: ReportStatus): TaskStatusName {
  switch (s.status) {
    case "queued":
    case "building":
      return "working";
    case "awaiting_confirmation":
      return "input_required";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    // Built (whatever happened to its approval afterwards), or refused before it was
    // built: the tool's work is over, and the result says which.
    default:
      return "completed";
  }
}

/** A short, human-readable line for statusMessage: real stages, from the Workflow's steps. */
function statusMessageOf(s: ReportStatus): string {
  if (s.status === "building" && s.progress) return `Reading orders: page ${s.progress.done} of ${s.progress.total}.`;
  if (s.status === "awaiting_confirmation") return `Waiting for the user to confirm a ${s.months}-month report.`;
  if (s.problem) return s.problem;
  if (s.report) return `Report ready: ${s.report.totalOrders} orders from ${s.fromMonth} to ${s.toMonth}.`;
  return s.stage;
}

/** The detailed task tasks/get returns, built from the report's live status. */
export function detailedTask(s: ReportStatus) {
  const status = taskStatusOf(s);
  const task: Record<string, unknown> = {
    taskId: s.runId,
    status,
    statusMessage: statusMessageOf(s),
    createdAt: s.startedAt,
    lastUpdatedAt: s.updatedAt,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  if (status === "input_required") {
    // One form, asked through the client's own elicitation UI. The answer comes back
    // with tasks/update under the same key.
    task.inputRequests = {
      [confirmKey(s.runId)]: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: `This sales report covers ${s.months} months (${s.fromMonth} to ${s.toMonth}), more than a year of orders, so it takes longer to build. Run it?`,
          requestedSchema: {
            type: "object",
            properties: { confirm: { type: "boolean", title: "Run this report", description: `Yes runs the ${s.months}-month report; no cancels it.` } },
            required: ["confirm"],
          },
        },
      },
    };
  }
  if (status === "completed") {
    // The task's result is the tool's result: text for the model, structured data for
    // the TaskStatus widget. A report refused before it was built is a tool error.
    task.result = { content: [{ type: "text", text: describeStatus(s) }], structuredContent: s, isError: s.report === null };
  }
  if (status === "failed") {
    task.error = { code: ProtocolErrorCode.InternalError, message: s.problem ?? "The report could not be built. Start a new one." };
  }
  return task;
}

// ------------------------------------------------------------------ the methods

// Loose objects: the request's params also carry _meta.
const taskIdParams = z.looseObject({ taskId: z.string().min(1).max(100) });
const updateParams = z.looseObject({
  taskId: z.string().min(1).max(100),
  // The SDK lifts inputResponses off the params (they are multi-round-trip wire
  // material) and hands them over as ctx.mcpReq.inputResponses; kept here as a fallback.
  inputResponses: z.record(z.string(), z.unknown()).optional(),
});

/** The one "not found", whatever the reason: missing, malformed, another company's or another member's. */
function taskNotFound(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
}

/** A client that didn't declare the extension may not use its methods. */
function requireTasks(ctx: ServerContext): void {
  if (!clientSupportsTasks(ctx)) {
    throw new ProtocolError(ProtocolErrorCode.MissingRequiredClientCapability, "This method needs the Tasks extension (io.modelcontextprotocol/tasks) in the request's client capabilities.", {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    });
  }
}

/** Only real report IDs reach the database; anything else is simply not found. */
function checkedId(taskId: string): string {
  if (!z.uuid().safeParse(taskId).success) throw taskNotFound();
  return taskId;
}

/** The task as this caller may see it, or the not-found error. */
async function visibleStatus(tenant: TenantContext, taskId: string): Promise<ReportStatus> {
  const status = await reportStatus(tenant, checkedId(taskId));
  if (!status) throw taskNotFound();
  return status;
}

/** What the starter answered in the form: true, false, or undefined (dismissed, or no answer for our key). */
export function confirmationAnswer(inputResponses: Record<string, unknown>, taskId: string): boolean | undefined {
  const parsed = z
    .looseObject({ action: z.enum(["accept", "decline", "cancel"]), content: z.looseObject({ confirm: z.boolean() }).optional() })
    .safeParse(inputResponses[confirmKey(taskId)]);
  if (!parsed.success) return undefined;
  if (parsed.data.action === "decline") return false;
  if (parsed.data.action === "accept" && parsed.data.content) return parsed.data.content.confirm;
  // "cancel" means the user closed the form without answering: keep waiting.
  return undefined;
}

/** Serves the Tasks extension on `mcp` for this request's caller. Call it before the server connects. */
export function registerTasks(mcp: McpServer, tenant: TenantContext): void {
  const server = mcp.server;
  server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.setRequestHandler("tasks/get", { params: taskIdParams }, async (params, ctx) => {
    requireTasks(ctx);
    return { resultType: "complete", ...detailedTask(await visibleStatus(tenant, params.taskId)) };
  });

  server.setRequestHandler("tasks/cancel", { params: taskIdParams }, async (params, ctx) => {
    requireTasks(ctx);
    requireWrite(tenant);
    try {
      await cancelReport(tenant, checkedId(params.taskId));
    } catch (error) {
      if (error instanceof ReportNotFoundError) throw taskNotFound();
      throw error;
    }
    // Eventually consistent, as the extension says: tasks/get shows the outcome.
    return { resultType: "complete" };
  });

  server.setRequestHandler("tasks/update", { params: updateParams }, async (params, ctx) => {
    requireTasks(ctx);
    requireWrite(tenant);
    const status = await visibleStatus(tenant, params.taskId);
    const inputResponses = ctx.mcpReq.inputResponses ?? params.inputResponses ?? {};
    const answer = confirmationAnswer(inputResponses, status.runId);
    // Answers for keys that aren't outstanding are ignored, as the extension says.
    if (status.status !== "awaiting_confirmation" || answer === undefined) return { resultType: "complete" };
    try {
      // Only the starter may answer: an admin who can see the task still can't
      // confirm someone else's report.
      await confirmReport(tenant, status.runId, answer);
    } catch (error) {
      if (error instanceof RecoverableError) throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
      throw error;
    }
    return { resultType: "complete" };
  });
}
