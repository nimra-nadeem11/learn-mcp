import { WorkflowEntrypoint, env, exports, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { z } from "zod";
import type { Tx } from "./db";
import { forTenant, resolveRoute } from "./router";
import { currentRole, tenantEnvelope, tenantEnvelopeSchema, type Role, type TenantContext, type TenantEnvelope } from "./tenant";
import { RecoverableError } from "./tool-errors";

// Step 13: year-end sales reports as a durable job, with Cloudflare Workflows.
//
// start_sales_report records a report in Neon and starts one run of the
// GenerateSalesReport Workflow, then answers at once with the run ID. The run reads
// the year's orders in pages, adds them up, saves the report and then WAITS, using
// no CPU, until an admin approves it with approve_report (or 7 days pass). Right
// before publishing it re-checks, in the database, that the approver is still an
// admin and the starter still a member.
//
// Durable execution: each step.do saves its result. If the Worker crashes or is
// redeployed mid-run, the run starts again from the top of run(), but every step that
// already finished returns its SAVED result instead of running again. So:
//   - step names are fixed (never a time or a random value), or saved results
//     would never match;
//   - anything with an effect (a database write) happens INSIDE a step;
//   - each step is idempotent, because a step that fails half-way is run again.
// Nothing is kept in the Worker's memory between steps (book lesson 17.4).

/** The Workflow's account-wide name. The step number keeps a later step's copy from sharing its runs. */
export const REPORT_WORKFLOW = "learn-mcp-step-13-generate-sales-report";
/** The event approve_report sends and the publish step waits for. */
export const APPROVAL_EVENT = "report-approved";
/** How long a finished report waits for an admin before it expires. */
export const APPROVAL_TIMEOUT = "7 days";
/** Orders read per page. A page's step returns only its totals, never the rows. */
export const PAGE_SIZE = 500;
/** A safety stop: 200 pages of 500 is 100,000 orders in one year. */
export const MAX_PAGES = 200;
/** How many products and customers the report lists. */
export const TOP_N = 10;
/** Who may start a report: any member. Publishing it needs an admin's approval. */
export const START_ROLES: readonly Role[] = ["admin", "member"];
/** Who may approve one. */
export const APPROVE_ROLES: readonly Role[] = ["admin"];

/** Every database step: 3 more tries, 10, 20 then 40 seconds apart, and at most a minute each. */
const DB_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" };

// ------------------------------------------------------------------ the params

/** What a run starts with: the step 7 tenant envelope, and the year to report on. */
export const reportParamsSchema = z.strictObject({
  tenant: tenantEnvelopeSchema,
  runId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

/** What approve_report sends with the event: who approved it, for the publish step to re-check. */
export const approvalSchema = z.strictObject({ approverId: tenantEnvelopeSchema.shape.userId, requestId: z.uuid() });
export type Approval = z.infer<typeof approvalSchema>;

// ------------------------------------------------------------------ the totals

/** One page's totals. Money is in paisa (whole numbers), so adding pages never drifts. */
export interface PageTotals {
  /** The last order_id read, where the next page starts. null when the page was empty. */
  lastOrderId: number | null;
  orders: number;
  byMonth: Record<string, { orders: number; paisa: number }>;
  byProduct: Record<string, { units: number; paisa: number }>;
  byCustomer: Record<string, { orders: number; paisa: number }>;
}

export const reportSummarySchema = z.object({
  year: z.number().int(),
  totalOrders: z.number().int(),
  totalRevenuePkr: z.number(),
  months: z.array(z.object({ month: z.string().describe("YYYY-MM"), orders: z.number().int(), revenuePkr: z.number() })).describe("All 12 months, in order, zeros included."),
  topProducts: z.array(z.object({ product: z.string(), units: z.number().int(), revenuePkr: z.number() })).describe(`The top ${TOP_N} products by revenue.`),
  topCustomers: z.array(z.object({ customer: z.string(), orders: z.number().int(), revenuePkr: z.number() })).describe(`The top ${TOP_N} customers by revenue.`),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

/**
 * Reads one page of the year's orders, after `afterOrderId`, and returns its totals.
 * Read-only, and the same page always gives the same totals, so a retry is harmless.
 * The page is fixed by order_id (keyset paging), not by OFFSET, so an order added
 * mid-run can't shift the pages a finished step already counted.
 */
export async function readPage(tx: Tx, orgId: string, year: number, afterOrderId: number, pageSize = PAGE_SIZE): Promise<PageTotals> {
  const { rows } = await tx.query<{ order_id: number; month: string; customer: string; product: string; units: number; paisa: string }>(
    `WITH page AS (
       SELECT o.order_id, o.order_date, o.customer_id FROM orders o
       WHERE o.org_id = $1 AND o.order_date >= make_date($2, 1, 1) AND o.order_date < make_date($2 + 1, 1, 1) AND o.order_id > $3
       ORDER BY o.order_id LIMIT $4
     )
     SELECT p.order_id, to_char(p.order_date, 'YYYY-MM') AS month, c.name AS customer, pr.name AS product,
            i.quantity::int AS units, round(i.unit_price * i.quantity * 100)::bigint::text AS paisa
     FROM page p
     JOIN customers c ON c.org_id = $1 AND c.customer_id = p.customer_id
     JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
     JOIN products pr ON pr.org_id = $1 AND pr.product_id = i.product_id
     ORDER BY p.order_id`,
    [orgId, year, afterOrderId, pageSize],
  );
  const totals: PageTotals = { lastOrderId: null, orders: 0, byMonth: {}, byProduct: {}, byCustomer: {} };
  const seenOrders = new Set<number>();
  for (const r of rows) {
    const paisa = Number(r.paisa);
    const firstLine = !seenOrders.has(r.order_id);
    seenOrders.add(r.order_id);
    totals.lastOrderId = Math.max(totals.lastOrderId ?? 0, r.order_id);
    const month = (totals.byMonth[r.month] ??= { orders: 0, paisa: 0 });
    month.paisa += paisa;
    const customer = (totals.byCustomer[r.customer] ??= { orders: 0, paisa: 0 });
    customer.paisa += paisa;
    const product = (totals.byProduct[r.product] ??= { units: 0, paisa: 0 });
    product.paisa += paisa;
    product.units += r.units;
    if (firstLine) {
      month.orders++;
      customer.orders++;
    }
  }
  totals.orders = seenOrders.size;
  return totals;
}

const pkr = (paisa: number) => paisa / 100;

/** Adds the pages up into the report. Pure: the same pages always give the same report. */
export function computeSummary(year: number, pages: PageTotals[]): ReportSummary {
  const months = new Map<string, { orders: number; paisa: number }>();
  for (let m = 1; m <= 12; m++) months.set(`${year}-${String(m).padStart(2, "0")}`, { orders: 0, paisa: 0 });
  const products = new Map<string, { units: number; paisa: number }>();
  const customers = new Map<string, { orders: number; paisa: number }>();
  let totalOrders = 0;
  for (const page of pages) {
    totalOrders += page.orders;
    for (const [k, v] of Object.entries(page.byMonth)) {
      const t = months.get(k)!;
      t.orders += v.orders;
      t.paisa += v.paisa;
    }
    for (const [k, v] of Object.entries(page.byProduct)) {
      const t = products.get(k) ?? { units: 0, paisa: 0 };
      products.set(k, { units: t.units + v.units, paisa: t.paisa + v.paisa });
    }
    for (const [k, v] of Object.entries(page.byCustomer)) {
      const t = customers.get(k) ?? { orders: 0, paisa: 0 };
      customers.set(k, { orders: t.orders + v.orders, paisa: t.paisa + v.paisa });
    }
  }
  // Ties are broken by name, so the order never depends on how the pages fell.
  const top = <T extends { paisa: number }>(m: Map<string, T>) => [...m.entries()].sort((a, b) => b[1].paisa - a[1].paisa || a[0].localeCompare(b[0])).slice(0, TOP_N);
  const totalPaisa = [...months.values()].reduce((s, v) => s + v.paisa, 0);
  return {
    year,
    totalOrders,
    totalRevenuePkr: pkr(totalPaisa),
    months: [...months.entries()].map(([month, v]) => ({ month, orders: v.orders, revenuePkr: pkr(v.paisa) })),
    topProducts: top(products).map(([product, v]) => ({ product, units: v.units, revenuePkr: pkr(v.paisa) })),
    topCustomers: top(customers).map(([customer, v]) => ({ customer, orders: v.orders, revenuePkr: pkr(v.paisa) })),
  };
}

// ------------------------------------------------------------------ the Workflow

type Outcome = { status: "published" | "refused" | "expired"; reason?: string };

/** What a log line about a run may hold: IDs and codes, never report figures. */
function logRun(event: string, params: Pick<ReportParams, "tenant" | "runId">, extra: Record<string, unknown> = {}) {
  console.warn(JSON.stringify({ event, requestId: params.tenant.requestId, orgId: params.tenant.orgId, runId: params.runId, ...extra }));
}

/** Runs `work` in the run's company: its own database, with the company set for row-level security. */
async function inCompany<T>(tenant: TenantEnvelope, work: (tx: Tx) => Promise<T>): Promise<T> {
  const route = await resolveRoute(tenant.orgId);
  return forTenant({ orgId: tenant.orgId, database: route.database }, work);
}

/** Moves the report on. Only from a status that isn't final, so a late or repeated step can't undo an ending. */
async function setReport(tx: Tx, p: ReportParams, fields: { status: string; stage: string; reason?: string | undefined }): Promise<void> {
  await tx.query(
    `UPDATE reports SET status = $3, stage = $4, stopped_reason = COALESCE($5, stopped_reason), updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND status NOT IN ('published', 'refused', 'expired', 'failed')`,
    [p.tenant.orgId, p.runId, fields.status, fields.stage, fields.reason ?? null],
  );
}

/** Ends the run as refused, with the reason the user will read. */
async function refuse(p: ReportParams, step: WorkflowStep, name: string, reason: string): Promise<Outcome> {
  await step.do(name, DB_STEP, () => inCompany(p.tenant, (tx) => setReport(tx, p, { status: "refused", stage: "stopped", reason })));
  logRun("report_refused", p, { at: name });
  return { status: "refused", reason };
}

/**
 * The generate_sales_report Workflow. Declared in cloudflare.config.ts with
 * exports.workflow, and started through `exports.GenerateSalesReport` (see
 * startReport): this Worker's own class, so it needs no bindings.workflow entry.
 */
export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<Outcome> {
    // A run's params are fixed when it is created, so checking them outside a step
    // gives the same answer on every replay. Wrong params will never work: stop.
    const p = reportParamsSchema.parse(event.payload);
    // The step the run is on. Rebuilt the same way on every replay, so after a
    // failure it names the step that failed (whose own writes were rolled back).
    const progress = { stage: "checking who started it" };
    try {
      return await this.steps(p, step, progress);
    } catch (error) {
      // A step that kept failing after its retries. Record where, so get_report_status
      // can tell the user, then fail the run so Cloudflare shows it as errored too.
      // (A crash outside this try is fine: get_report_status also reads the run's own status.)
      await step.do("record-failure", DB_STEP, () =>
        inCompany(p.tenant, (tx) =>
          setReport(tx, p, { status: "failed", stage: progress.stage, reason: `The step "${progress.stage}" kept failing after its retries, so the report was not finished. Start a new report.` }),
        ),
      );
      logRun("report_failed", p, { error: (error as Error).name });
      throw error;
    }
  }

  private async steps(p: ReportParams, step: WorkflowStep, progress: { stage: string }): Promise<Outcome> {
    const { orgId, userId } = p.tenant;

    // 1. Is the starter still a member? The role from the request that started the
    //    run counts for nothing: they may have been removed since. Read-only.
    const starterRole = await step.do("check-starter", DB_STEP, async () => (await currentRole(env.DB, userId, orgId)) ?? "none");
    if (!START_ROLES.includes(starterRole as Role)) {
      return refuse(p, step, "refuse-starter", "Stopped: the user who started this report is no longer a member of the company, so it was not built.");
    }

    // 2. Read the year's orders, a page at a time. Each page is its own step with a
    //    fixed name (read-page-1, read-page-2, ...): its small totals are saved, so a
    //    crash on page 7 resumes on page 7. The raw rows are never saved (each step's
    //    result must stay under 1 MiB; a year of rows could be far more).
    const pages: PageTotals[] = [];
    let after = 0;
    for (let n = 1; n <= MAX_PAGES; n++) {
      progress.stage = `reading orders, page ${n}`;
      const page = await step.do(`read-page-${n}`, DB_STEP, () =>
        inCompany(p.tenant, async (tx) => {
          await setReport(tx, p, { status: "building", stage: progress.stage });
          return readPage(tx, orgId, p.year, after);
        }),
      );
      if (page.lastOrderId === null) break;
      pages.push(page);
      after = page.lastOrderId;
      if (page.orders < PAGE_SIZE) break;
    }

    // 3. Add the pages up. Pure arithmetic on saved results: the same every time.
    progress.stage = "adding up the totals";
    const summary = await step.do("compute-totals", async () => computeSummary(p.year, pages));

    // 4. Save the report on its own row (keyed by company and run), ready to approve.
    //    Running this twice writes the same values to the same row.
    progress.stage = "saving the report";
    await step.do("save-report", DB_STEP, () =>
      inCompany(p.tenant, async (tx) => {
        await tx.query(
          `UPDATE reports SET summary = $3, status = 'awaiting_approval', stage = 'waiting for approval', updated_at = now()
           WHERE org_id = $1 AND run_id = $2 AND status IN ('queued', 'building', 'awaiting_approval')`,
          [orgId, p.runId, JSON.stringify(summary)],
        );
      }),
    );

    // 5. Wait for an admin. While it waits the run hibernates: no CPU, nothing in
    //    memory, and a redeploy doesn't lose it. If nobody approves in time,
    //    waitForEvent throws and the report expires.
    let approval: Approval;
    try {
      const received = await step.waitForEvent<Approval>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      approval = approvalSchema.parse(received.payload);
    } catch {
      const reason = `Expired: no admin approved the report within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report if it is still needed.`;
      await step.do("mark-expired", DB_STEP, () => inCompany(p.tenant, (tx) => setReport(tx, p, { status: "expired", stage: "stopped", reason })));
      logRun("report_expired", p);
      return { status: "expired", reason };
    }

    // 6. Publish, but only if both people still have the right RIGHT NOW. Approval
    //    may have come days ago; the approver may have been demoted since, or the
    //    starter removed. The check and the write are in the same step, so a retry
    //    checks again. UPDATE ... WHERE status = 'awaiting_approval' publishes once.
    progress.stage = "publishing";
    return step.do("publish", DB_STEP, async (): Promise<Outcome> => {
      const approverRole = await currentRole(env.DB, approval.approverId, orgId);
      const starterNow = await currentRole(env.DB, userId, orgId);
      let reason: string | undefined;
      if (!approverRole || !APPROVE_ROLES.includes(approverRole)) {
        reason = approverRole
          ? "Refused: the admin who approved this report is no longer an admin of the company, so it was not published. An admin can start a new report."
          : "Refused: the admin who approved this report is no longer a member of the company, so it was not published. An admin can start a new report.";
      } else if (!starterNow) {
        reason = "Refused: the user who started this report is no longer a member of the company, so it was not published.";
      }
      await inCompany(p.tenant, async (tx) => {
        if (reason) {
          await setReport(tx, p, { status: "refused", stage: "stopped", reason });
        } else {
          await tx.query(
            `UPDATE reports SET status = 'published', stage = 'published', approved_by = $3, published_at = now(), updated_at = now()
             WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_approval'`,
            [orgId, p.runId, approval.approverId],
          );
        }
      });
      logRun(reason ? "report_refused" : "report_published", p, { approverRequestId: approval.requestId });
      return reason ? { status: "refused", reason } : { status: "published" };
    });
  }
}

// ------------------------------------------------------------------ the tools' side

/** This Worker's own Workflow, through exports (declared in cloudflare.config.ts). */
function reportWorkflow(): Workflow<ReportParams> {
  return exports.GenerateSalesReport;
}

/** Records the report and starts its run. Answers at once: the run goes on by itself. */
export async function startReport(tenant: TenantContext, year: number): Promise<{ runId: string; year: number }> {
  const runId = crypto.randomUUID();
  await forTenant(tenant, (tx) => tx.query("INSERT INTO reports (org_id, run_id, started_by, year) VALUES ($1, $2, $3, $4)", [tenant.orgId, runId, tenant.userId, year]));
  try {
    // The run's ID is the report's ID, so a status check can find both.
    await reportWorkflow().create({ id: runId, params: { tenant: tenantEnvelope(tenant), runId, year } });
  } catch (error) {
    console.error(JSON.stringify({ event: "report_start_failed", requestId: tenant.requestId, orgId: tenant.orgId, runId, error: (error as Error).name }));
    await forTenant(tenant, (tx) =>
      tx.query("UPDATE reports SET status = 'failed', stage = 'not started', stopped_reason = $3, updated_at = now() WHERE org_id = $1 AND run_id = $2", [
        tenant.orgId,
        runId,
        "The report's job could not be started.",
      ]),
    );
    throw new RecoverableError("Stockroom couldn't start the report just now, so nothing was started. Wait a few seconds and call start_sales_report again.");
  }
  return { runId, year };
}

export const REPORT_STATUSES = ["queued", "building", "awaiting_approval", "published", "refused", "expired", "failed"] as const;

export const reportStatusOutput = z.object({
  runId: z.string(),
  year: z.number().int(),
  status: z.enum(REPORT_STATUSES).describe("queued or building: still working. awaiting_approval: ready, waiting for an admin to call approve_report. published, refused, expired, failed: finished."),
  stage: z.string().describe("The step the run is on, in plain words."),
  finished: z.boolean().describe("True once nothing more will happen to this report."),
  startedAt: z.string(),
  // z.union with z.null(), not .nullable(): some clients refuse a JSON Schema "type" list.
  problem: z.union([z.string().describe("Why it stopped, or what went wrong"), z.null().describe("Nothing went wrong")]),
  nextStep: z.string().describe("What the model should do next."),
  report: z.union([reportSummarySchema.describe("The finished report"), z.null().describe("Not built yet, or stopped before it was")]),
});
export type ReportStatus = z.infer<typeof reportStatusOutput>;

const NEXT_STEP: Record<ReportStatus["status"], string> = {
  queued: "The run is starting. Call get_report_status again in a few seconds.",
  building: "The run is reading orders. Call get_report_status again in a few seconds.",
  awaiting_approval: "The report is ready. Show it to the user. An admin of the company publishes it with approve_report and this runId.",
  published: "Done: the report is published.",
  refused: "Done: the report was not published. Read problem to the user; an admin can start a new report with start_sales_report.",
  expired: "Done: nobody approved the report in time. Start a new one with start_sales_report if it is still needed.",
  failed: "Done: the report could not be built. Start a new one with start_sales_report; if it fails again, try later.",
};

/**
 * One of the company's reports (the newest, or the one named), with the run's live
 * status, or null if the company has no such report. Row-level security already
 * hides other companies' rows; the org_id filter says so plainly.
 */
export async function reportStatus(tenant: TenantContext, runId: string | undefined): Promise<ReportStatus | null> {
  const row = await forTenant(tenant, async (tx) => {
    const { rows } = await tx.query<{ run_id: string; year: number; status: ReportStatus["status"]; stage: string; summary: ReportSummary | null; stopped_reason: string | null; created_at: string }>(
      `SELECT run_id, year, status, stage, summary, stopped_reason, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
       FROM reports WHERE org_id = $1 AND ($2::uuid IS NULL OR run_id = $2::uuid)
       ORDER BY created_at DESC LIMIT 1`,
      [tenant.orgId, runId ?? null],
    );
    return rows[0];
  });
  if (!row) return null;

  let status = row.status;
  let problem = row.stopped_reason;
  // Still working, says Neon. Ask Cloudflare too: a run that crashed outside a step,
  // or was terminated, can't update its own row.
  if (status === "queued" || status === "building") {
    try {
      const live = await (await reportWorkflow().get(row.run_id)).status();
      if (live.status === "errored" || live.status === "terminated") {
        status = "failed";
        problem = `The run stopped (${live.status}) during "${row.stage}" after its retries, so the report was not finished.`;
      }
    } catch (error) {
      // Not found or not answering: report what Neon says.
      console.warn(JSON.stringify({ event: "report_status_unavailable", requestId: tenant.requestId, orgId: tenant.orgId, runId: row.run_id, error: (error as Error).name }));
    }
  }
  const final = status === "published" || status === "refused" || status === "expired" || status === "failed";
  return {
    runId: row.run_id,
    year: row.year,
    status,
    stage: row.stage,
    finished: final,
    startedAt: row.created_at,
    problem,
    nextStep: NEXT_STEP[status],
    report: row.summary ? reportSummarySchema.parse(row.summary) : null,
  };
}

/**
 * Sends the approval event to one of the company's runs that is waiting for it.
 * The caller's role has been checked by the tool; the publish step checks it again.
 */
export async function approveReport(tenant: TenantContext, runId: string): Promise<{ runId: string; alreadyApproved: boolean }> {
  const row = await forTenant(tenant, async (tx) => {
    const { rows } = await tx.query<{ status: ReportStatus["status"] }>("SELECT status FROM reports WHERE org_id = $1 AND run_id = $2", [tenant.orgId, runId]);
    return rows[0];
  });
  if (!row) throw new RecoverableError(`No report ${runId} was found in your company. Check the runId that start_sales_report returned, or call get_report_status without a runId.`);
  if (row.status === "published") return { runId, alreadyApproved: true };
  if (row.status === "queued" || row.status === "building") {
    throw new RecoverableError(`Report ${runId} is still being built (${row.status}), so it can't be approved yet. Call get_report_status until its status is awaiting_approval, then approve it.`);
  }
  if (row.status !== "awaiting_approval") {
    throw new RecoverableError(`Report ${runId} has finished as ${row.status}, so there is nothing to approve. Call get_report_status to see why, or start a new report.`);
  }
  const approval: Approval = { approverId: tenant.userId, requestId: tenant.requestId };
  // Only this one run gets the event. If two admins approve at once, the first
  // event resumes the run; the publish step writes once either way.
  await (await reportWorkflow().get(runId)).sendEvent({ type: APPROVAL_EVENT, payload: approval });
  return { runId, alreadyApproved: false };
}
