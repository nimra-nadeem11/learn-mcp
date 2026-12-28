import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { forTenant } from "../src/router";
import { APPROVAL_EVENT, computeSummary, readPage, type PageTotals, type ReportParams } from "../src/reports";
import { asRole } from "./admin";
import { addMember, callConfirmed as callTool, connect, removeMember, signUp, type User } from "./helpers";
// Step 16: destructive tools ask first; callConfirmed answers yes the way a client
// without elicitation does (test/confirm.test.ts tests the asking itself).

// Step 13: year-end reports as a Cloudflare Workflow. The tests drive the real
// tools; the Worker starts each run through exports, and introspectWorkflow (through
// the test-only REPORT_WORKFLOW binding in vitest.config.ts) watches those runs and
// can fail a step, time out the wait, or hand it an approval event.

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

/** Calls get_report_status until the report reaches one of `statuses`, as the model would. */
async function waitForReport(token: string, runId: string, statuses: string[], seconds = 40) {
  let status = await ok(token, "get_report_status", { runId });
  for (let i = 0; i < seconds * 4 && !statuses.includes(status.status); i++) {
    await new Promise((r) => setTimeout(r, 250));
    status = await ok(token, "get_report_status", { runId });
  }
  expect(statuses, JSON.stringify(status)).toContain(status.status);
  return status;
}

/** The year's figures straight from the database, to check the report against. */
async function expected(orgId: string, year: number) {
  return asRole("postgres", async (c) => {
    const { rows } = await c.query(
      `SELECT count(DISTINCT o.order_id)::int AS orders, COALESCE(sum(i.unit_price * i.quantity), 0)::numeric(14,2)::float8 AS revenue
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND extract(year FROM o.order_date) = $2`,
      [orgId, year],
    );
    return rows[0] as { orders: number; revenue: number };
  });
}

async function reportRow(orgId: string, runId: string) {
  return asRole("postgres", async (c) => (await c.query("SELECT status, stopped_reason, approved_by, started_by FROM reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0]);
}

async function setRole(user: User, orgId: string, role: "admin" | "member") {
  await env.DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind(role, user.userId, orgId).run();
}

describe("computeSummary", () => {
  it("adds pages up, fills every month, and breaks ties by name", () => {
    const page = (o: Partial<PageTotals>): PageTotals => ({ lastOrderId: 1, orders: 0, byMonth: {}, byProduct: {}, byCustomer: {}, ...o });
    const summary = computeSummary("2026-01", "2026-12", [
      page({ orders: 2, byMonth: { "2026-01": { orders: 2, paisa: 30_050 } }, byProduct: { Tea: { units: 3, paisa: 30_050 } }, byCustomer: { B: { orders: 2, paisa: 30_050 } } }),
      page({ orders: 1, byMonth: { "2026-03": { orders: 1, paisa: 30_050 } }, byProduct: { Rice: { units: 1, paisa: 30_050 } }, byCustomer: { A: { orders: 1, paisa: 30_050 } } }),
    ]);
    expect(summary.totalOrders).toBe(3);
    expect(summary.totalRevenuePkr).toBe(601);
    expect(summary.months).toHaveLength(12);
    expect(summary.months[1]).toEqual({ month: "2026-02", orders: 0, revenuePkr: 0 });
    expect(summary.topProducts.map((p) => p.product)).toEqual(["Rice", "Tea"]);
    expect(summary.topCustomers.map((c) => c.customer)).toEqual(["A", "B"]);
  });
});

describe("start_sales_report, get_report_status and approve_report", () => {
  let admin: { user: User; token: string };
  beforeAll(async () => {
    admin = await seededAdmin("Report Admin");
  });

  it("builds the report in the background, waits for approval, then publishes it", async () => {
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    const started = await ok(admin.token, "start_sales_report", { year: 2026 });
    expect(started).toMatchObject({ runId: expect.any(String), fromMonth: "2026-01", toMonth: "2026-12", months: 12, needsConfirmation: false });

    const ready = await waitForReport(admin.token, started.runId, ["awaiting_approval"]);
    const truth = await expected(admin.user.personalOrgId, 2026);
    expect(truth.orders).toBeGreaterThan(0);
    expect(ready).toMatchObject({ finished: false, stage: "waiting for approval", problem: null });
    expect(ready.report.totalOrders).toBe(truth.orders);
    expect(ready.report.totalRevenuePkr).toBeCloseTo(truth.revenue, 2);
    expect(ready.report.months).toHaveLength(12);
    expect(ready.report.topProducts.length).toBeGreaterThan(0);

    expect(await ok(admin.token, "approve_report", { runId: started.runId })).toEqual({ runId: started.runId, alreadyApproved: false });
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "published" });

    const published = await ok(admin.token, "get_report_status", { runId: started.runId });
    expect(published).toMatchObject({ status: "published", finished: true });
    expect((await reportRow(admin.user.personalOrgId, started.runId)).approved_by).toBe(admin.user.userId);
    // Approving again sends nothing: the run published once.
    expect(await ok(admin.token, "approve_report", { runId: started.runId })).toEqual({ runId: started.runId, alreadyApproved: true });
    // With no runId, the company's newest report.
    expect((await ok(admin.token, "get_report_status")).runId).toBe(started.runId);
  }, 60_000);

  it("retries a failed step and still writes the report once", async () => {
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    await runs.modifyAll(async (m) => {
      await m.disableRetryDelays();
      // Neon "times out" twice on the first page and on the save; the retries succeed.
      await m.mockStepError({ name: "read-page-1" }, new Error("Neon timeout"), 2);
      await m.mockStepError({ name: "save-report" }, new Error("Neon timeout"), 1);
    });
    const started = await ok(admin.token, "start_sales_report", { year: 2026 });
    const ready = await waitForReport(admin.token, started.runId, ["awaiting_approval"]);
    expect(ready.report.totalOrders).toBe((await expected(admin.user.personalOrgId, 2026)).orders);
    const rows = await asRole("postgres", async (c) => (await c.query("SELECT count(*)::int AS n FROM reports WHERE org_id = $1 AND run_id = $2", [admin.user.personalOrgId, started.runId])).rows[0].n);
    expect(rows).toBe(1);
  }, 60_000);

  it("reports a step that keeps failing: where, why, and what to do next", async () => {
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    await runs.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read-page-1" }, new Error("Neon timeout"));
    });
    const started = await ok(admin.token, "start_sales_report", { year: 2026 });
    const [run] = await runs.get();
    await run!.waitForStatus("errored");
    const failed = await ok(admin.token, "get_report_status", { runId: started.runId });
    expect(failed).toMatchObject({ status: "failed", finished: true, report: null });
    expect(failed.problem).toContain("reading orders, page 1");
    expect(failed.nextStep).toContain("Start a new one");
    expect(JSON.stringify(failed)).not.toContain("Neon timeout");
  }, 60_000);

  it("expires when nobody approves in time", async () => {
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    await runs.modifyAll((m) => m.forceEventTimeout({ name: "wait-for-approval" }));
    const started = await ok(admin.token, "start_sales_report", { year: 2026 });
    const expired = await waitForReport(admin.token, started.runId, ["expired"]);
    expect(expired.problem).toContain("no admin approved");
    expect(await failText(admin.token, "approve_report", { runId: started.runId })).toContain("finished as expired");
  }, 60_000);

  it("lets any member start a report, but only an admin approve it", async () => {
    const member = await signUp("Report Member");
    await addMember(member, admin.user.personalOrgId, "member");
    const token = await connect(member, admin.user.personalOrgId);
    const started = await ok(token, "start_sales_report", { year: 2026 });
    await waitForReport(token, started.runId, ["awaiting_approval"]);
    expect(await failText(token, "approve_report", { runId: started.runId })).toContain("only admins");
  }, 60_000);

  it("can't approve a report that is still being built", async () => {
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    // Hold the run on its first page, failing slowly, so it is still building.
    await runs.modifyAll((m) => m.mockStepError({ name: "read-page-1" }, new Error("slow"), 1));
    const started = await ok(admin.token, "start_sales_report", { year: 2026 });
    expect(await failText(admin.token, "approve_report", { runId: started.runId })).toContain("still being built");
  }, 60_000);
});

describe("authority at run time", () => {
  it("does not publish when the approver is demoted between approving and publishing", async () => {
    const { user, token } = await seededAdmin("Report Demoted Approver");
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    // The publish step's first try fails, so it runs again 10 seconds later: the
    // demotion below lands after the approval and before the publish that counts.
    await runs.modifyAll((m) => m.mockStepError({ name: "publish" }, new Error("Neon timeout"), 1));
    const started = await ok(token, "start_sales_report", { year: 2026 });
    await waitForReport(token, started.runId, ["awaiting_approval"]);
    await ok(token, "approve_report", { runId: started.runId });
    await setRole(user, user.personalOrgId, "member");

    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toMatchObject({ status: "refused" });
    const row = await reportRow(user.personalOrgId, started.runId);
    expect(row).toMatchObject({ status: "refused", approved_by: null });
    expect(row.stopped_reason).toContain("no longer an admin");
  }, 60_000);

  it("does not publish when the approver was removed from the company before the publish step", async () => {
    const { user, token } = await seededAdmin("Report Removed Approver");
    const other = await signUp("Report Other Admin");
    await addMember(other, user.personalOrgId, "admin");
    await removeMember(other, user.personalOrgId);
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    // An approval that came from `other` while they were still an admin.
    await runs.modifyAll((m) => m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: other.userId, requestId: crypto.randomUUID() } }));
    const started = await ok(token, "start_sales_report", { year: 2026 });
    const done = await waitForReport(token, started.runId, ["refused", "published"]);
    expect(done.status).toBe("refused");
    expect(done.problem).toContain("no longer a member");
  }, 60_000);

  it("does not publish when the starter left the company before the publish step", async () => {
    const { user, token } = await seededAdmin("Report Starter Owner");
    const starter = await signUp("Report Leaving Starter");
    await addMember(starter, user.personalOrgId, "member");
    const starterToken = await connect(starter, user.personalOrgId);
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    const started = await ok(starterToken, "start_sales_report", { year: 2026 });
    await waitForReport(token, started.runId, ["awaiting_approval"]);
    await removeMember(starter, user.personalOrgId);
    await ok(token, "approve_report", { runId: started.runId });
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    const row = await reportRow(user.personalOrgId, started.runId);
    expect(row.status).toBe("refused");
    expect(row.stopped_reason).toContain("started this report is no longer a member");
  }, 60_000);

  it("builds nothing for a starter who was removed before the run began", async () => {
    const { user } = await seededAdmin("Report Gone Starter");
    const gone = await signUp("Report Gone Member");
    const runId = crypto.randomUUID();
    await asRole("postgres", (c) => c.query("INSERT INTO reports (org_id, run_id, started_by, year, from_month, to_month) VALUES ($1, $2, $3, 2026, '2026-01-01', '2026-12-01')", [user.personalOrgId, runId, gone.userId]));
    const params: ReportParams = { tenant: { orgId: user.personalOrgId, userId: gone.userId, requestId: crypto.randomUUID() }, runId, fromMonth: "2026-01", toMonth: "2026-12" };
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await reportRow(user.personalOrgId, runId)).toMatchObject({ status: "refused", stopped_reason: expect.stringContaining("no longer a member") });
  }, 60_000);
});

describe("tenant isolation", () => {
  it("never shows or approves another company's run", async () => {
    const a = await seededAdmin("Report Company A");
    const b = await seededAdmin("Report Company B");
    const started = await ok(a.token, "start_sales_report", { year: 2026 });
    await waitForReport(a.token, started.runId, ["awaiting_approval"]);

    // B is an admin of B, guessing A's runId: the same answer as a runId that exists nowhere.
    const nowhere = crypto.randomUUID();
    const seen = await failText(b.token, "get_report_status", { runId: started.runId });
    expect(seen.replace(started.runId, "?")).toBe((await failText(b.token, "get_report_status", { runId: nowhere })).replace(nowhere, "?"));
    const approved = await failText(b.token, "approve_report", { runId: started.runId });
    expect(approved).toContain("No report");
    expect((await reportRow(a.user.personalOrgId, started.runId)).status).toBe("awaiting_approval");
    // B's newest report is none at all: A's run is invisible to B.
    expect(await failText(b.token, "get_report_status", {})).toContain("no reports yet");
  }, 60_000);

  it("reads only the run's company, whatever page it is on", async () => {
    const a = await seededAdmin("Report Pages A");
    const b = await seededAdmin("Report Pages B");
    const read = (orgId: string, size: number) =>
      forTenant({ orgId, database: "HYPERDRIVE" }, async (tx) => {
        const pages: PageTotals[] = [];
        for (let after = 0; ; ) {
          const page = await readPage(tx, orgId, "2026-01", "2026-12", after, size);
          if (page.lastOrderId === null) break;
          pages.push(page);
          after = page.lastOrderId;
        }
        return computeSummary("2026-01", "2026-12", pages);
      });
    // Small pages give the same report as one big page, and the right total for A alone.
    const small = await read(a.user.personalOrgId, 7);
    expect(small).toEqual(await read(a.user.personalOrgId, 10_000));
    expect(small.totalOrders).toBe((await expected(a.user.personalOrgId, 2026)).orders);
    // A's run names A in its envelope; B's row-level security would show it nothing of A's.
    const asB = await forTenant({ orgId: b.user.personalOrgId, database: "HYPERDRIVE" }, (tx) => readPage(tx, a.user.personalOrgId, "2026-01", "2026-12", 0));
    expect(asB.orders).toBe(0);
  }, 60_000);
});
