import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { confirmKey, TASKS_EXTENSION } from "../src/tasks";
import { asRole } from "./admin";
import { addMember, callConfirmed as callTool, connect, removeMember, rpc, signUp, MCP_URL, type User } from "./helpers";
// Step 16: destructive tools ask first; callConfirmed answers yes the way a client
// without elicitation does (test/confirm.test.ts tests the asking itself).

// Step 14: sales reports as MCP tasks (io.modelcontextprotocol/tasks). The tests
// speak the extension the way a client that supports it does: they declare it in
// each request's client capabilities, call generate_sales_report, then poll
// tasks/get, answer with tasks/update and stop with tasks/cancel. Behind every task
// is a real run of the step 13 Workflow, watched with introspectWorkflow.

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

/** One request from a client that supports Tasks (or, with tasks: false, one that doesn't). */
async function taskRpc(token: string, method: string, params: Record<string, unknown>, opts: { tasks?: boolean; name?: string } = {}): Promise<any> {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      host: "localhost",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      // The extension asks for Mcp-Name: the tool's name, or the task's ID.
      ...(opts.name ? { "mcp-name": opts.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": opts.tasks === false ? {} : { extensions: { [TASKS_EXTENSION]: {} } },
        },
      },
    }),
  });
  // 200 for every answer, except a request refused before it reaches a handler
  // (a missing client capability is refused by the SDK with HTTP 400 and -32021).
  expect([200, 400]).toContain(response.status);
  return response.json();
}

const generate = (token: string, fromMonth: string, toMonth: string, tasks = true) =>
  taskRpc(token, "tools/call", { name: "generate_sales_report", arguments: { fromMonth, toMonth } }, { tasks, name: "generate_sales_report" });
const getTask = (token: string, taskId: string, tasks = true) => taskRpc(token, "tasks/get", { taskId }, { tasks, name: taskId });
const cancelTask = (token: string, taskId: string) => taskRpc(token, "tasks/cancel", { taskId }, { name: taskId });
const updateTask = (token: string, taskId: string, inputResponses: Record<string, unknown>) => taskRpc(token, "tasks/update", { taskId, inputResponses }, { name: taskId });
const accept = (taskId: string, confirm: boolean) => ({ [confirmKey(taskId)]: { action: "accept", content: { confirm } } });

/** Polls tasks/get, as a client would, until the task reaches one of `statuses`. */
async function waitForTask(token: string, taskId: string, statuses: string[], seconds = 40) {
  let reply = await getTask(token, taskId);
  for (let i = 0; i < seconds * 4 && !statuses.includes(reply.result?.status); i++) {
    await new Promise((r) => setTimeout(r, 250));
    reply = await getTask(token, taskId);
  }
  expect(statuses, JSON.stringify(reply)).toContain(reply.result?.status);
  return reply.result;
}

async function seededAdmin(name: string): Promise<{ user: User; token: string }> {
  const user = await signUp(name);
  await asRole("stockroom_owner", (client) => seedCompany(client, user.personalOrgId));
  return { user, token: await connect(user) };
}

async function memberOf(orgId: string, name: string): Promise<{ user: User; token: string }> {
  const user = await signUp(name);
  await addMember(user, orgId, "member");
  return { user, token: await connect(user, orgId) };
}

async function reportRow(orgId: string, runId: string) {
  return asRole("postgres", async (c) => (await c.query("SELECT status, stopped_reason, progress_done, progress_total FROM reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0]);
}

describe("the Tasks extension", () => {
  let admin: { user: User; token: string };
  beforeAll(async () => {
    admin = await seededAdmin("Task Admin");
  });

  it("is advertised in server/discover", async () => {
    const { result } = await rpc(admin.token, "server/discover", {});
    expect(result.capabilities.extensions[TASKS_EXTENSION]).toEqual({});
  });

  it("returns a task handle at once, then the report through tasks/get, with real progress", async () => {
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    const reply = await generate(admin.token, "2026-01", "2026-06");
    // The handle: the Workflow instance ID, durable before it is returned.
    expect(reply.result).toMatchObject({ resultType: "task", taskId: expect.any(String), status: "working", ttlMs: expect.any(Number), pollIntervalMs: 5000 });
    const taskId = reply.result.taskId as string;
    // Exactly one Workflow run was started for it.
    expect(await runs.get()).toHaveLength(1);

    const done = await waitForTask(admin.token, taskId, ["completed"]);
    expect(done).toMatchObject({ resultType: "complete", taskId, status: "completed" });
    expect(done.result.isError).toBe(false);
    expect(done.result.structuredContent).toMatchObject({ runId: taskId, fromMonth: "2026-01", toMonth: "2026-06", months: 6, status: "awaiting_approval" });
    expect(done.result.structuredContent.report.months).toHaveLength(6);
    expect(done.result.content[0].text).toContain("orders");
    // Progress came from the Workflow's steps: every page read, out of the pages counted.
    const row = await reportRow(admin.user.personalOrgId, taskId);
    expect(row.progress_total).toBeGreaterThan(0);
    expect(row.progress_done).toBe(row.progress_total);
  }, 60_000);

  it("falls back to a plain runId for a client without Tasks, and get_report_status still works", async () => {
    const reply = await generate(admin.token, "2026-01", "2026-03", false);
    expect(reply.result.resultType).not.toBe("task");
    expect(reply.result.isError).toBeFalsy();
    const { runId } = reply.result.structuredContent;
    expect(reply.result.content[0].text).toContain("get_report_status");
    let status = (await callTool(admin.token, "get_report_status", { runId })).result.structuredContent;
    for (let i = 0; i < 160 && status.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 250));
      status = (await callTool(admin.token, "get_report_status", { runId })).result.structuredContent;
    }
    expect(status).toMatchObject({ status: "awaiting_approval", months: 3 });
  }, 60_000);

  it("refuses the task methods to a client that didn't declare the extension", async () => {
    const reply = await generate(admin.token, "2026-01", "2026-02");
    const refused = await getTask(admin.token, reply.result.taskId, false);
    expect(refused.error.code).toBe(-32021);
    expect(refused.error.data.requiredCapabilities.extensions[TASKS_EXTENSION]).toEqual({});
  }, 60_000);

  it("reports a run that kept failing as a failed task, with a reason and no internals", async () => {
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    await runs.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "count-orders" }, new Error("Neon timeout"));
    });
    const { result } = await generate(admin.token, "2026-01", "2026-06");
    const failed = await waitForTask(admin.token, result.taskId, ["failed"]);
    expect(failed.error.message).toContain("counting orders");
    expect(JSON.stringify(failed)).not.toContain("Neon timeout");
  }, 60_000);

  it("rejects a bad range before it starts anything", async () => {
    const reply = await generate(admin.token, "2026-06", "2026-01");
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("after toMonth");
  });
});

describe("input_required: confirming a report longer than a year", () => {
  let admin: { user: User; token: string };
  beforeAll(async () => {
    admin = await seededAdmin("Task Confirm Admin");
  });

  it("asks with a form, waits, and runs once the starter accepts through tasks/update", async () => {
    const { result } = await generate(admin.token, "2025-01", "2026-06");
    const waiting = await waitForTask(admin.token, result.taskId, ["input_required"]);
    const form = waiting.inputRequests[confirmKey(result.taskId)];
    expect(form).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { required: ["confirm"] } } });
    expect(form.params.message).toContain("18 months");
    // Nothing was read while it waited.
    expect((await reportRow(admin.user.personalOrgId, result.taskId)).progress_total).toBeNull();

    expect((await updateTask(admin.token, result.taskId, accept(result.taskId, true))).result).toEqual(expect.objectContaining({ resultType: "complete" }));
    const done = await waitForTask(admin.token, result.taskId, ["completed"]);
    expect(done.result.structuredContent.report.months).toHaveLength(18);
  }, 60_000);

  it("is cancelled when the starter says no", async () => {
    const { result } = await generate(admin.token, "2025-01", "2026-06");
    await waitForTask(admin.token, result.taskId, ["input_required"]);
    await updateTask(admin.token, result.taskId, { [confirmKey(result.taskId)]: { action: "decline" } });
    const done = await waitForTask(admin.token, result.taskId, ["cancelled"]);
    expect(done.statusMessage).toContain("chose not to run");
  }, 60_000);

  it("works without Tasks too: get_report_status asks, confirm_report answers", async () => {
    const reply = await generate(admin.token, "2025-01", "2026-06", false);
    const { runId, needsConfirmation } = reply.result.structuredContent;
    expect(needsConfirmation).toBe(true);
    let status = (await callTool(admin.token, "get_report_status", { runId })).result.structuredContent;
    for (let i = 0; i < 160 && status.status !== "awaiting_confirmation"; i++) {
      await new Promise((r) => setTimeout(r, 250));
      status = (await callTool(admin.token, "get_report_status", { runId })).result.structuredContent;
    }
    expect(status.nextStep).toContain("confirm_report");
    expect((await callTool(admin.token, "confirm_report", { runId, confirmed: true })).result.isError).toBeFalsy();
    for (let i = 0; i < 160 && status.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 250));
      status = (await callTool(admin.token, "get_report_status", { runId })).result.structuredContent;
    }
    expect(status.report.months).toHaveLength(18);
  }, 60_000);

  it("only the starter can answer: an admin who can see the task still can't confirm it", async () => {
    const starter = await memberOf(admin.user.personalOrgId, "Task Starter");
    const { result } = await generate(starter.token, "2025-01", "2026-06");
    await waitForTask(starter.token, result.taskId, ["input_required"]);
    expect((await getTask(admin.token, result.taskId)).result.status).toBe("input_required");
    const refused = await updateTask(admin.token, result.taskId, accept(result.taskId, true));
    expect(refused.error.message).toContain("Only the user who started");
    expect((await getTask(starter.token, result.taskId)).result.status).toBe("input_required");
  }, 60_000);

  it("cancels, with a clear reason, when the starter is removed while the task waits", async () => {
    const starter = await memberOf(admin.user.personalOrgId, "Task Leaving Starter");
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    // The check after the answer fails once and runs again 10 seconds later: the
    // removal below lands after the answer and before the check that counts.
    await runs.modifyAll((m) => m.mockStepError({ name: "check-confirmation" }, new Error("Neon timeout"), 1));
    const { result } = await generate(starter.token, "2025-01", "2026-06");
    await waitForTask(starter.token, result.taskId, ["input_required"]);
    await updateTask(starter.token, result.taskId, accept(result.taskId, true));
    await removeMember(starter.user, admin.user.personalOrgId);

    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toMatchObject({ status: "cancelled" });
    const row = await reportRow(admin.user.personalOrgId, result.taskId);
    expect(row).toMatchObject({ status: "cancelled", progress_total: null });
    expect(row.stopped_reason).toContain("left the company while it waited");
    // The admin (still a member) sees the task cancelled, with that reason.
    const seen = (await getTask(admin.token, result.taskId)).result;
    expect(seen.status).toBe("cancelled");
    expect(seen.statusMessage).toContain("left the company");
  }, 60_000);
});

describe("cancellation", () => {
  it("terminates the Workflow run behind the task, so nothing is built or published later", async () => {
    const { user, token } = await seededAdmin("Task Canceller");
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    // A long report waits for confirmation: a run that is alive and not finished.
    const { result } = await generate(token, "2025-01", "2026-06");
    await waitForTask(token, result.taskId, ["input_required"]);

    expect((await cancelTask(token, result.taskId)).result).toEqual(expect.objectContaining({ resultType: "complete" }));
    const [run] = await runs.get();
    await run!.waitForStatus("terminated");
    const cancelled = (await getTask(token, result.taskId)).result;
    expect(cancelled.status).toBe("cancelled");
    expect(await reportRow(user.personalOrgId, result.taskId)).toMatchObject({ status: "cancelled", progress_total: null });
    // A late answer finds nothing waiting, and the task stays cancelled.
    await updateTask(token, result.taskId, accept(result.taskId, true));
    expect((await getTask(token, result.taskId)).result.status).toBe("cancelled");
  }, 60_000);

  it("works without Tasks too: cancel_sales_report terminates the run, and leaves a finished report alone", async () => {
    const { user, token } = await seededAdmin("Tool Canceller");
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    const started = await callTool(token, "generate_sales_report", { fromMonth: "2025-01", toMonth: "2026-06" });
    const runId = started.result.structuredContent.runId as string;
    await waitForTask(token, runId, ["input_required"]);

    const cancelled = await callTool(token, "cancel_sales_report", { runId });
    expect(cancelled.result.structuredContent).toEqual({ runId, status: "cancelled" });
    const [run] = await runs.get();
    await run!.waitForStatus("terminated");
    expect(await reportRow(user.personalOrgId, runId)).toMatchObject({ status: "cancelled" });
    // Twice is the same as once.
    expect((await callTool(token, "cancel_sales_report", { runId })).result.structuredContent.status).toBe("cancelled");
  }, 60_000);

  it("cancel_sales_report refuses another company's report exactly like one that doesn't exist", async () => {
    const a = await seededAdmin("Tool Cancel A");
    const b = await seededAdmin("Tool Cancel B");
    const started = await callTool(a.token, "generate_sales_report", { fromMonth: "2025-01", toMonth: "2026-06" });
    const runId = started.result.structuredContent.runId as string;
    await waitForTask(a.token, runId, ["input_required"]);
    const foreign = await callTool(b.token, "cancel_sales_report", { runId });
    const missing = await callTool(b.token, "cancel_sales_report", { runId: crypto.randomUUID() });
    expect(foreign.result.isError).toBe(true);
    expect(foreign.result.content[0].text.replace(runId, "ID")).toBe(missing.result.content[0].text.replace(/[0-9a-f-]{36}/, "ID"));
    expect(await reportRow(a.user.personalOrgId, runId)).toMatchObject({ status: "awaiting_confirmation" });
  }, 60_000);
});

describe("tenant isolation", () => {
  it("refuses another company's task ID in tasks/get, tasks/cancel and tasks/update, exactly like one that doesn't exist", async () => {
    const a = await seededAdmin("Task Company A");
    const b = await seededAdmin("Task Company B");
    const { result } = await generate(a.token, "2025-01", "2026-06");
    await waitForTask(a.token, result.taskId, ["input_required"]);
    const nowhere = crypto.randomUUID();

    for (const call of [
      (id: string) => getTask(b.token, id),
      (id: string) => cancelTask(b.token, id),
      (id: string) => updateTask(b.token, id, accept(id, true)),
    ]) {
      const foreign = await call(result.taskId);
      const missing = await call(nowhere);
      expect(foreign.error, JSON.stringify(foreign)).toEqual(missing.error);
      expect(foreign.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
    }
    // A malformed ID gets the same answer too.
    expect((await getTask(b.token, "not-a-task")).error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
    // A's task is untouched: still waiting for A's answer.
    expect((await getTask(a.token, result.taskId)).result.status).toBe("input_required");
  }, 60_000);

  it("refuses another member's task inside the same company, but lets an admin manage it", async () => {
    const owner = await seededAdmin("Task Shared Company");
    const starter = await memberOf(owner.user.personalOrgId, "Task Member One");
    const colleague = await memberOf(owner.user.personalOrgId, "Task Member Two");
    const { result } = await generate(starter.token, "2025-01", "2026-06");
    await waitForTask(starter.token, result.taskId, ["input_required"]);
    const nowhere = crypto.randomUUID();

    expect((await getTask(colleague.token, result.taskId)).error).toEqual((await getTask(colleague.token, nowhere)).error);
    expect((await cancelTask(colleague.token, result.taskId)).error).toEqual((await cancelTask(colleague.token, nowhere)).error);
    expect((await getTask(starter.token, result.taskId)).result.status).toBe("input_required");
    // An admin of the company may cancel it.
    await cancelTask(owner.token, result.taskId);
    expect((await getTask(starter.token, result.taskId)).result.status).toBe("cancelled");
  }, 60_000);
});
