import { withSpan } from "./tracing";
import { getPlan, planDroppedSince } from "./billing";
import { planIdSchema } from "./plans";
import { WorkflowEntrypoint, env, exports, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { z } from "zod";
import type { Tx } from "./db";
import { forTenant, resolveRoute } from "./router";
import { currentRole, tenantEnvelope, tenantEnvelopeSchema, type Role, type TenantContext, type TenantEnvelope } from "./tenant";
import { RecoverableError } from "./tool-errors";

// Step 13: sales reports as a durable job, with Cloudflare Workflows.
// Step 14: the same job, also served as an MCP task (src/tasks.ts), over any run of
// months, with real progress, a confirmation for reports longer than a year, and
// cancellation.
//
// A report is recorded in Neon and built by one run of the GenerateSalesReport
// Workflow, whose instance ID is the report's run_id, which is also the task's
// taskId. The run counts the orders, reads them in pages, adds them up, saves the
// report and then WAITS, using no CPU, until an admin approves it with
// approve_report (or 7 days pass). Right before publishing it re-checks, in the
// database, that the approver is still an admin and the starter still a member.
//
// Durable execution: each step.do saves its result. If the Worker crashes or is
// redeployed mid-run, the run starts again from the top of run(), but every step that
// already finished returns its SAVED result instead of running again. So:
//   - step names are fixed (never a time or a random value), or saved results
//     would never match;
//   - anything with an effect (a database write) happens INSIDE a step;
//   - each step is idempotent, because a step that fails half-way is run again.
// Nothing is kept in the Worker's memory between requests (book lesson 17.4): a
// report's status always comes from its Neon row and its Workflow instance.

/** The Workflow's account-wide name. The step number keeps a later step's copy from sharing its runs. */
export const REPORT_WORKFLOW = "learn-mcp-step-20-generate-sales-report";
/** The event approve_report sends and the publish step waits for. */
export const APPROVAL_EVENT = "report-approved";
/** How long a finished report waits for an admin before it expires. */
export const APPROVAL_TIMEOUT = "7 days";
/** The event tasks/update (or confirm_report) sends to a report waiting for its starter. */
export const CONFIRM_EVENT = "report-confirmed";
/** How long a report longer than a year waits for its starter to confirm it. */
export const CONFIRM_TIMEOUT = "1 day";
/** Reports longer than this many months ask the starter to confirm first. */
export const CONFIRM_OVER_MONTHS = 12;
/** The longest report: five years of months. */
export const MAX_MONTHS = 60;
/** Orders read per page. A page's step returns only its totals, never the rows. */
export const PAGE_SIZE = 500;
/** A safety stop: 200 pages of 500 is 100,000 orders in one report. */
export const MAX_PAGES = 200;
/** How many products and customers the report lists. */
export const TOP_N = 10;
/** Who may start a report: any member. Publishing it needs an admin's approval. */
export const START_ROLES: readonly Role[] = ["admin", "member"];
/** Who may approve one. */
export const APPROVE_ROLES: readonly Role[] = ["admin"];

/** Every database step: 3 more tries, 10, 20 then 40 seconds apart, and at most a minute each. */
const DB_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" };

// ------------------------------------------------------------------ months

/** A calendar month, written YYYY-MM. */
export const monthSchema = z
  .string()
  .regex(/^(20\d\d|2100)-(0[1-9]|1[0-2])$/, "Write the month as YYYY-MM, for example 2026-01.")
  .describe("A calendar month, YYYY-MM, for example 2026-01.");

/** Every month from `from` to `to`, both included, as YYYY-MM. */
export function monthsBetween(from: string, to: string): string[] {
  const months: string[] = [];
  let [y, m] = from.split("-").map(Number) as [number, number];
  const [ty, tm] = to.split("-").map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    months.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
  return months;
}

/** Checks a range from a tool: in order, and not too long. Throws a RecoverableError the model can act on. */
export function checkRange(fromMonth: string, toMonth: string): number {
  const count = monthsBetween(fromMonth, toMonth).length;
  if (count === 0) throw new RecoverableError(`fromMonth (${fromMonth}) is after toMonth (${toMonth}). Swap them, or check the months the user asked for. Nothing was started.`);
  if (count > MAX_MONTHS) throw new RecoverableError(`A report can cover at most ${MAX_MONTHS} months, and ${fromMonth} to ${toMonth} is ${count}. Split it into shorter reports. Nothing was started.`);
  return count;
}

// ------------------------------------------------------------------ the params

/** What a run starts with: the step 7 tenant envelope, and the months to report on. */
/** Why a run stopped after the company's plan went down (step 20). */
const PLAN_CHANGED = "Cancelled: the company's plan changed (cancelled or downgraded) after this report was started, so it was not built. Start it again on the current plan if it is still needed.";

export const reportParamsSchema = z.strictObject({
  tenant: tenantEnvelopeSchema,
  runId: z.uuid(),
  fromMonth: monthSchema,
  toMonth: monthSchema,
  // Step 20: the plan the company was on when the report started. Optional, so runs
  // started before step 20 still parse. If the plan is lower at a run-time check
  // (cancelled, downgraded), the run stops instead of finishing on a plan it no longer has.
  plan: planIdSchema.optional(),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

/** What approve_report sends with the event: who approved it, for the publish step to re-check. */
export const approvalSchema = z.strictObject({ approverId: tenantEnvelopeSchema.shape.userId, requestId: z.uuid() });
export type Approval = z.infer<typeof approvalSchema>;

/** What tasks/update (or confirm_report) sends: who answered, and their answer. */
export const confirmationSchema = z.strictObject({ userId: tenantEnvelopeSchema.shape.userId, requestId: z.uuid(), confirmed: z.boolean() });
export type Confirmation = z.infer<typeof confirmationSchema>;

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
  fromMonth: z.string().describe("YYYY-MM"),
  toMonth: z.string().describe("YYYY-MM"),
  totalOrders: z.number().int(),
  totalRevenuePkr: z.number(),
  months: z.array(z.object({ month: z.string().describe("YYYY-MM"), orders: z.number().int(), revenuePkr: z.number() })).describe("Every month of the report, in order, zeros included."),
  topProducts: z.array(z.object({ product: z.string(), units: z.number().int(), revenuePkr: z.number() })).describe(`The top ${TOP_N} products by revenue.`),
  topCustomers: z.array(z.object({ customer: z.string(), orders: z.number().int(), revenuePkr: z.number() })).describe(`The top ${TOP_N} customers by revenue.`),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

/** The SQL condition for "an order of this company in these months" ($1 org, $2 first month, $3 last month). */
const IN_RANGE = "o.org_id = $1 AND o.order_date >= ($2 || '-01')::date AND o.order_date < (($3 || '-01')::date + interval '1 month')";

/** How many orders the report will read, so progress can say "page 3 of 7". Read-only. */
export async function countOrders(tx: Tx, orgId: string, fromMonth: string, toMonth: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders o WHERE ${IN_RANGE}`, [orgId, fromMonth, toMonth]);
  return rows[0]?.n ?? 0;
}

/** Pages to read for `orders` orders (at least 1: an empty report still reads one page). */
export function pagesFor(orders: number): number {
  return Math.min(MAX_PAGES, Math.max(1, Math.ceil(orders / PAGE_SIZE)));
}

/**
 * Reads one page of the report's orders, after `afterOrderId`, and returns its totals.
 * Read-only, and the same page always gives the same totals, so a retry is harmless.
 * The page is fixed by order_id (keyset paging), not by OFFSET, so an order added
 * mid-run can't shift the pages a finished step already counted.
 */
export async function readPage(tx: Tx, orgId: string, fromMonth: string, toMonth: string, afterOrderId: number, pageSize = PAGE_SIZE): Promise<PageTotals> {
  const { rows } = await tx.query<{ order_id: number; month: string; customer: string; product: string; units: number; paisa: string }>(
    `WITH page AS (
       SELECT o.order_id, o.order_date, o.customer_id FROM orders o
       WHERE ${IN_RANGE} AND o.order_id > $4
       ORDER BY o.order_id LIMIT $5
     )
     SELECT p.order_id, to_char(p.order_date, 'YYYY-MM') AS month, c.name AS customer, pr.name AS product,
            i.quantity::int AS units, round(i.unit_price * i.quantity * 100)::bigint::text AS paisa
     FROM page p
     JOIN customers c ON c.org_id = $1 AND c.customer_id = p.customer_id
     JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
     JOIN products pr ON pr.org_id = $1 AND pr.product_id = i.product_id
     ORDER BY p.order_id`,
    [orgId, fromMonth, toMonth, afterOrderId, pageSize],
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
export function computeSummary(fromMonth: string, toMonth: string, pages: PageTotals[]): ReportSummary {
  const months = new Map<string, { orders: number; paisa: number }>();
  for (const m of monthsBetween(fromMonth, toMonth)) months.set(m, { orders: 0, paisa: 0 });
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
    fromMonth,
    toMonth,
    totalOrders,
    totalRevenuePkr: pkr(totalPaisa),
    months: [...months.entries()].map(([month, v]) => ({ month, orders: v.orders, revenuePkr: pkr(v.paisa) })),
    topProducts: top(products).map(([product, v]) => ({ product, units: v.units, revenuePkr: pkr(v.paisa) })),
    topCustomers: top(customers).map(([customer, v]) => ({ customer, orders: v.orders, revenuePkr: pkr(v.paisa) })),
  };
}

// ------------------------------------------------------------------ the Workflow

type Outcome = { status: "published" | "refused" | "expired" | "cancelled"; reason?: string };

/** Statuses after which nothing more happens to a report. */
const FINAL = "('published', 'refused', 'expired', 'failed', 'cancelled')";

/** What a log line about a run may hold: IDs and codes, never report figures. */
function logRun(event: string, params: Pick<ReportParams, "tenant" | "runId">, extra: Record<string, unknown> = {}) {
  console.warn(JSON.stringify({ event, requestId: params.tenant.requestId, orgId: params.tenant.orgId, runId: params.runId, ...extra }));
}

/** Runs `work` in the run's company: its own database, with the company set for row-level security. */
async function inCompany<T>(tenant: TenantEnvelope, work: (tx: Tx) => Promise<T>): Promise<T> {
  const route = await resolveRoute(tenant.orgId);
  return forTenant({ orgId: tenant.orgId, database: route.database }, work);
}

interface ReportUpdate {
  status: string;
  stage: string;
  reason?: string | undefined;
  progressDone?: number | undefined;
  progressTotal?: number | undefined;
}

/** Moves the report on. Only from a status that isn't final, so a late or repeated step can't undo an ending (a cancel included). */
async function setReport(tx: Tx, orgId: string, runId: string, u: ReportUpdate): Promise<void> {
  await tx.query(
    `UPDATE reports SET status = $3, stage = $4, stopped_reason = COALESCE($5, stopped_reason),
            progress_done = COALESCE($6, progress_done), progress_total = COALESCE($7, progress_total), updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND status NOT IN ${FINAL}`,
    [orgId, runId, u.status, u.stage, u.reason ?? null, u.progressDone ?? null, u.progressTotal ?? null],
  );
}

/** Ends the run as `status` (refused or cancelled), with the reason the user will read. */
async function stop(p: ReportParams, step: WorkflowStep, name: string, status: "refused" | "cancelled", reason: string): Promise<Outcome> {
  await step.do(name, DB_STEP, () => inCompany(p.tenant, (tx) => setReport(tx, p.tenant.orgId, p.runId, { status, stage: "stopped", reason })));
  logRun(`report_${status}`, p, { at: name });
  return { status, reason };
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
      // A step that kept failing after its retries. Record where, so the status can
      // tell the user, then fail the run so Cloudflare shows it as errored too.
      // (A crash outside this try is fine: reportStatus also reads the run's own status.)
      await step.do("record-failure", DB_STEP, () =>
        inCompany(p.tenant, (tx) =>
          setReport(tx, p.tenant.orgId, p.runId, {
            status: "failed",
            stage: progress.stage,
            reason: `The step "${progress.stage}" kept failing after its retries, so the report was not finished. Start a new report.`,
          }),
        ),
      );
      logRun("report_failed", p, { error: (error as Error).name });
      throw error;
    }
  }

  private async steps(p: ReportParams, step: WorkflowStep, progress: { stage: string }): Promise<Outcome> {
    const { orgId, userId } = p.tenant;
    const monthCount = monthsBetween(p.fromMonth, p.toMonth).length;

    // 1. Is the starter still a member? The role from the request that started the
    //    run counts for nothing: they may have been removed since. Read-only.
    const starterRole = await step.do("check-starter", DB_STEP, async () => (await currentRole(env.DB, userId, orgId)) ?? "none");
    if (!START_ROLES.includes(starterRole as Role)) {
      return stop(p, step, "refuse-starter", "refused", "Stopped: the user who started this report is no longer a member of the company, so it was not built.");
    }

    // 1b. Step 20: is the company still on the plan the report was started on? Read from
    //     Neon, not the cache. A cancellation since then stops the run before any order is read.
    if (await step.do("check-plan", DB_STEP, () => planDroppedSince(orgId, p.plan))) {
      return stop(p, step, "cancel-plan-changed", "cancelled", PLAN_CHANGED);
    }

    // 2. A report longer than a year is big: ask the starter to confirm before any
    //    order is read. The task shows input_required with a form (src/tasks.ts), or
    //    get_report_status tells the model to ask and call confirm_report. The run
    //    hibernates until the answer comes, or CONFIRM_TIMEOUT passes.
    if (monthCount > CONFIRM_OVER_MONTHS) {
      progress.stage = "waiting for confirmation";
      await step.do("ask-confirmation", DB_STEP, () =>
        inCompany(p.tenant, (tx) => setReport(tx, orgId, p.runId, { status: "awaiting_confirmation", stage: `waiting for the starter to confirm a ${monthCount}-month report` })),
      );
      let answer: Confirmation;
      try {
        const received = await step.waitForEvent<Confirmation>("wait-for-confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
        answer = confirmationSchema.parse(received.payload);
      } catch {
        return stop(p, step, "cancel-unconfirmed", "cancelled", `Cancelled: nobody confirmed this ${monthCount}-month report within ${CONFIRM_TIMEOUT}, so no orders were read. Start it again if it is still needed.`);
      }
      // The answer must come from the starter (tasks/update already checked; this
      // checks again, because an event is only data), who must STILL be a member:
      // they may have been removed while the run waited.
      const starterNow = await step.do("check-confirmation", DB_STEP, async () => (await currentRole(env.DB, userId, orgId)) ?? "none");
      if (answer.userId !== userId) {
        return stop(p, step, "cancel-wrong-user", "cancelled", "Cancelled: the confirmation did not come from the user who started this report, so no orders were read.");
      }
      if (!START_ROLES.includes(starterNow as Role)) {
        return stop(p, step, "cancel-starter-removed", "cancelled", "Cancelled: the user who started this report left the company while it waited for confirmation, so no orders were read.");
      }
      if (!answer.confirmed) {
        return stop(p, step, "cancel-declined", "cancelled", `Cancelled: the user chose not to run this ${monthCount}-month report, so no orders were read.`);
      }
    }

    // Step 20: checked again after a confirmation wait, which can last days.
    if (monthCount > CONFIRM_OVER_MONTHS && (await step.do("check-plan-again", DB_STEP, () => planDroppedSince(orgId, p.plan)))) {
      return stop(p, step, "cancel-plan-changed-later", "cancelled", PLAN_CHANGED);
    }

    // 3. Count the orders, so progress can show real stages: page n of total.
    progress.stage = "counting orders";
    const totalPages = await step.do("count-orders", DB_STEP, () =>
      inCompany(p.tenant, async (tx) => {
        const pages = pagesFor(await countOrders(tx, orgId, p.fromMonth, p.toMonth));
        await setReport(tx, orgId, p.runId, { status: "building", stage: `reading orders, page 1 of ${pages}`, progressDone: 0, progressTotal: pages });
        return pages;
      }),
    );

    // 4. Read the orders, a page at a time. Each page is its own step with a fixed
    //    name (read-page-1, read-page-2, ...): its small totals are saved, so a crash
    //    on page 7 resumes on page 7. The raw rows are never saved (each step's result
    //    must stay under 1 MiB). Each page records its progress in the same step.
    const pages: PageTotals[] = [];
    let after = 0;
    for (let n = 1; n <= MAX_PAGES; n++) {
      progress.stage = `reading orders, page ${n} of ${Math.max(n, totalPages)}`;
      const page = await step.do(`read-page-${n}`, DB_STEP, () =>
        inCompany(p.tenant, async (tx) => {
          const totals = await readPage(tx, orgId, p.fromMonth, p.toMonth, after);
          await setReport(tx, orgId, p.runId, { status: "building", stage: progress.stage, progressDone: n, progressTotal: Math.max(n, totalPages) });
          return totals;
        }),
      );
      if (page.lastOrderId === null) break;
      pages.push(page);
      after = page.lastOrderId;
      if (page.orders < PAGE_SIZE) break;
    }

    // 5. Add the pages up. Pure arithmetic on saved results: the same every time.
    progress.stage = "adding up the totals";
    const summary = await step.do("compute-totals", async () => computeSummary(p.fromMonth, p.toMonth, pages));

    // 6. Save the report on its own row (keyed by company and run). From here the
    //    task is completed: the report is its result. Running this twice writes the
    //    same values to the same row; a cancelled report stays cancelled.
    progress.stage = "saving the report";
    await step.do("save-report", DB_STEP, () =>
      inCompany(p.tenant, async (tx) => {
        await tx.query(
          `UPDATE reports SET summary = $3, status = 'awaiting_approval', stage = 'waiting for approval', progress_done = progress_total, updated_at = now()
           WHERE org_id = $1 AND run_id = $2 AND status IN ('queued', 'building', 'awaiting_approval')`,
          [orgId, p.runId, JSON.stringify(summary)],
        );
      }),
    );

    // 7. Wait for an admin. While it waits the run hibernates: no CPU, nothing in
    //    memory, and a redeploy doesn't lose it. If nobody approves in time,
    //    waitForEvent throws and the report expires.
    let approval: Approval;
    try {
      const received = await step.waitForEvent<Approval>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      approval = approvalSchema.parse(received.payload);
    } catch {
      const reason = `Expired: no admin approved the report within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report if it is still needed.`;
      await step.do("mark-expired", DB_STEP, () => inCompany(p.tenant, (tx) => setReport(tx, orgId, p.runId, { status: "expired", stage: "stopped", reason })));
      logRun("report_expired", p);
      return { status: "expired", reason };
    }

    // 8. Publish, but only if both people still have the right RIGHT NOW. Approval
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
          await setReport(tx, orgId, p.runId, { status: "refused", stage: "stopped", reason });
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

export interface StartedReport {
  runId: string;
  fromMonth: string;
  toMonth: string;
  months: number;
  needsConfirmation: boolean;
  /** When the report was recorded, ISO 8601, for the task's createdAt. */
  createdAt: string;
}

/**
 * Records the report and starts its run. Answers at once: the run goes on by itself.
 * When this returns, the report's row and run both exist, so tasks/get for its runId
 * already answers (the Tasks extension requires a task to be durable first).
 */
export async function startReport(tenant: TenantContext, fromMonth: string, toMonth: string): Promise<StartedReport> {
  const months = checkRange(fromMonth, toMonth);
  const runId = crypto.randomUUID();
  const createdAt = await forTenant(tenant, async (tx) => {
    const { rows } = await tx.query<{ created_at: string }>(
      `INSERT INTO reports (org_id, run_id, started_by, year, from_month, to_month)
       VALUES ($1, $2, $3, $4, ($5 || '-01')::date, ($6 || '-01')::date)
       RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at`,
      [tenant.orgId, runId, tenant.userId, Number(fromMonth.slice(0, 4)), fromMonth, toMonth],
    );
    return rows[0]!.created_at;
  });
  try {
    // Step 20: the plan it starts on, so a later cancellation can stop it.
    const { plan } = await getPlan(tenant);
    // The run's ID is the report's ID (and the task's ID), so a status check can find both.
    await withSpan("workflow.create", { "workflow.name": REPORT_WORKFLOW, "stockroom.org_id": tenant.orgId }, () =>
      reportWorkflow().create({ id: runId, params: { tenant: tenantEnvelope(tenant), runId, fromMonth, toMonth, plan } }),
    );
  } catch (error) {
    console.error(JSON.stringify({ event: "report_start_failed", requestId: tenant.requestId, orgId: tenant.orgId, runId, error: (error as Error).name }));
    await forTenant(tenant, (tx) =>
      tx.query("UPDATE reports SET status = 'failed', stage = 'not started', stopped_reason = $3, updated_at = now() WHERE org_id = $1 AND run_id = $2", [
        tenant.orgId,
        runId,
        "The report's job could not be started.",
      ]),
    );
    throw new RecoverableError("Stockroom couldn't start the report just now, so nothing was started. Wait a few seconds and try again.");
  }
  return { runId, fromMonth, toMonth, months, needsConfirmation: months > CONFIRM_OVER_MONTHS, createdAt };
}

export const REPORT_STATUSES = ["queued", "awaiting_confirmation", "building", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"] as const;
export type ReportStatusName = (typeof REPORT_STATUSES)[number];

export const reportStatusOutput = z.object({
  runId: z.string(),
  fromMonth: z.string().describe("YYYY-MM"),
  toMonth: z.string().describe("YYYY-MM"),
  months: z.number().int().describe("How many months the report covers."),
  status: z
    .enum(REPORT_STATUSES)
    .describe(
      "queued or building: still working. awaiting_confirmation: waiting for the user who started it to confirm (confirm_report). awaiting_approval: built, waiting for an admin to call approve_report. published, refused, expired, failed, cancelled: finished.",
    ),
  stage: z.string().describe("The step the run is on, in plain words."),
  progress: z.union([
    z.object({ done: z.number().int(), total: z.number().int() }).describe("Pages of orders read, out of pages to read"),
    z.null().describe("Not counted yet"),
  ]),
  finished: z.boolean().describe("True once nothing more will happen to this report."),
  startedAt: z.string(),
  updatedAt: z.string(),
  // z.union with z.null(), not .nullable(): some clients refuse a JSON Schema "type" list.
  problem: z.union([z.string().describe("Why it stopped, or what went wrong"), z.null().describe("Nothing went wrong")]),
  nextStep: z.string().describe("What the model should do next."),
  report: z.union([reportSummarySchema.describe("The finished report"), z.null().describe("Not built yet, or stopped before it was")]),
});
export type ReportStatus = z.infer<typeof reportStatusOutput>;

const NEXT_STEP: Record<ReportStatusName, string> = {
  queued: "The run is starting. Check again in a few seconds. If the user wants to stop it, call cancel_sales_report.",
  awaiting_confirmation:
    "The report covers more than a year. Tell the user how many months it covers and ask whether to run it; then call confirm_report with this runId and their answer. Don't confirm for them.",
  building: "The run is reading orders. Check again in a few seconds. If the user wants to stop it, call cancel_sales_report.",
  awaiting_approval: "The report is ready. Show it to the user. An admin of the company publishes it with approve_report and this runId.",
  published: "Done: the report is published.",
  refused: "Done: the report was not published. Read problem to the user; an admin can start a new report.",
  expired: "Done: nobody approved the report in time. Start a new one if it is still needed.",
  failed: "Done: the report could not be built. Start a new one; if it fails again, try later.",
  cancelled: "Done: the report was cancelled. Read problem to the user; start a new one if it is still needed.",
};

export const FINAL_STATUSES: readonly ReportStatusName[] = ["published", "refused", "expired", "failed", "cancelled"];

interface ReportRow {
  run_id: string;
  started_by: string;
  from_month: string;
  to_month: string;
  status: ReportStatusName;
  stage: string;
  summary: ReportSummary | null;
  stopped_reason: string | null;
  progress_done: number | null;
  progress_total: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * Who may see or cancel a report: the member who started it, or an admin of its
 * company. Another member of the same company may not (book lesson 18.12): a task
 * ID is not a permission. Row-level security already hides other companies.
 */
export function mayManage(tenant: TenantContext, startedBy: string): boolean {
  return startedBy === tenant.userId || APPROVE_ROLES.includes(tenant.role);
}

/** One report row of the caller's company that the caller may see, or undefined. */
async function readRow(tenant: TenantContext, runId: string | undefined): Promise<ReportRow | undefined> {
  const iso = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
  return forTenant(tenant, async (tx) => {
    // A member sees only the reports they started; an admin sees all the company's.
    // Step 13's year reports have no from_month: they cover January to December.
    const { rows } = await tx.query<ReportRow>(
      `SELECT run_id, started_by,
              to_char(COALESCE(from_month, make_date(year, 1, 1)), 'YYYY-MM') AS from_month,
              to_char(COALESCE(to_month, make_date(year, 12, 1)), 'YYYY-MM') AS to_month,
              status, stage, summary, stopped_reason, progress_done, progress_total,
              ${iso("created_at")} AS created_at, ${iso("updated_at")} AS updated_at
       FROM reports
       WHERE org_id = $1 AND ($2::uuid IS NULL OR run_id = $2::uuid) AND ($3 OR started_by = $4)
       ORDER BY created_at DESC LIMIT 1`,
      [tenant.orgId, runId ?? null, APPROVE_ROLES.includes(tenant.role), tenant.userId],
    );
    return rows[0];
  });
}

/**
 * One of the company's reports (the newest, or the one named), with the run's live
 * status, or null if there is no such report the caller may see. A report of another
 * company, or another member's, gives the same null as one that doesn't exist.
 */
export async function reportStatus(tenant: TenantContext, runId: string | undefined): Promise<ReportStatus | null> {
  const row = await readRow(tenant, runId);
  if (!row) return null;

  let status = row.status;
  let problem = row.stopped_reason;
  // Still working, says Neon. Ask Cloudflare too: a run that crashed outside a step,
  // or was terminated, can't update its own row.
  if (status === "queued" || status === "building" || status === "awaiting_confirmation") {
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
  return {
    runId: row.run_id,
    fromMonth: row.from_month,
    toMonth: row.to_month,
    months: monthsBetween(row.from_month, row.to_month).length,
    status,
    stage: row.stage,
    progress: row.progress_total === null ? null : { done: row.progress_done ?? 0, total: row.progress_total },
    finished: FINAL_STATUSES.includes(status),
    startedAt: row.created_at,
    updatedAt: row.updated_at,
    problem,
    nextStep: NEXT_STEP[status],
    report: row.summary ? reportSummarySchema.parse(row.summary) : null,
  };
}

/** Thrown when a report can't be found for the caller: missing, another company's, or another member's. */
export class ReportNotFoundError extends RecoverableError {
  constructor(runId: string) {
    super(`No report ${runId} was found for you in your company. Check the runId (or taskId) the report was started with, or call get_report_status without a runId.`);
  }
}

/**
 * Cancels one report: terminates its Workflow run, so nothing more is read, saved or
 * published, and marks it cancelled. Only while it is still being built or waiting
 * for confirmation; a built report (the task is completed) is left as it is.
 * Returns the status it ended with.
 */
export async function cancelReport(tenant: TenantContext, runId: string): Promise<ReportStatusName> {
  const row = await readRow(tenant, runId);
  if (!row) throw new ReportNotFoundError(runId);
  if (row.status !== "queued" && row.status !== "building" && row.status !== "awaiting_confirmation") return row.status;
  try {
    // Stops the run for good: no step runs after this, so a cancelled report can
    // never be saved or published later.
    await (await reportWorkflow().get(runId)).terminate();
  } catch (error) {
    // Already finished, or gone: the row update below still records the cancel.
    console.warn(JSON.stringify({ event: "report_terminate_failed", requestId: tenant.requestId, orgId: tenant.orgId, runId, error: (error as Error).name }));
  }
  await forTenant(tenant, (tx) =>
    setReport(tx, tenant.orgId, runId, { status: "cancelled", stage: "stopped", reason: "Cancelled by the user, so the report was not finished." }),
  );
  console.warn(JSON.stringify({ event: "report_cancelled", requestId: tenant.requestId, orgId: tenant.orgId, runId }));
  return (await readRow(tenant, runId))?.status ?? "cancelled";
}

/**
 * Sends the starter's answer to a report waiting for confirmation. Only the member
 * who started it may answer (not even an admin answers for them); the run checks
 * again that they are still a member when the answer arrives.
 */
export async function confirmReport(tenant: TenantContext, runId: string, confirmed: boolean): Promise<{ runId: string; confirmed: boolean }> {
  const row = await readRow(tenant, runId);
  if (!row) throw new ReportNotFoundError(runId);
  if (row.started_by !== tenant.userId) {
    throw new RecoverableError(`Only the user who started report ${runId} can confirm it. Nothing was sent; ask them to confirm it.`);
  }
  if (row.status !== "awaiting_confirmation") {
    throw new RecoverableError(`Report ${runId} is not waiting for confirmation (it is ${row.status}), so nothing was sent. Call get_report_status to see where it is.`);
  }
  const answer: Confirmation = { userId: tenant.userId, requestId: tenant.requestId, confirmed };
  await (await reportWorkflow().get(runId)).sendEvent({ type: CONFIRM_EVENT, payload: answer });
  return { runId, confirmed };
}

/**
 * Sends the approval event to one of the company's runs that is waiting for it.
 * The caller's role has been checked by the tool; the publish step checks it again.
 */
export async function approveReport(tenant: TenantContext, runId: string): Promise<{ runId: string; alreadyApproved: boolean }> {
  const row = await readRow(tenant, runId);
  if (!row) throw new RecoverableError(`No report ${runId} was found in your company. Check the runId the report was started with, or call get_report_status without a runId.`);
  if (row.status === "published") return { runId, alreadyApproved: true };
  if (row.status === "queued" || row.status === "building" || row.status === "awaiting_confirmation") {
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

/** The status in a few lines, for the text next to the structured result (and the task's result). */
export function describeStatus(s: ReportStatus): string {
  const period = `${s.fromMonth} to ${s.toMonth}`;
  const lines = [`Report ${s.runId} for ${period}: ${s.status} (${s.stage}).`];
  if (s.progress && !s.finished && s.status === "building") lines.push(`Progress: page ${s.progress.done} of ${s.progress.total}.`);
  if (s.problem) lines.push(s.problem);
  if (s.report) {
    // The whole (small) report in the text too: some clients show the model only the
    // text, and without it the model goes and asks other tools for the same figures.
    const money = (n: number) => `${n.toLocaleString("en-US")} PKR`;
    lines.push(`${s.report.totalOrders} orders, ${money(s.report.totalRevenuePkr)} from ${period}.`);
    lines.push(`By month: ${s.report.months.map((m) => `${m.month} ${m.orders} orders ${money(m.revenuePkr)}`).join("; ")}.`);
    lines.push(`Top products: ${s.report.topProducts.slice(0, 5).map((p) => `${p.product} ${p.units} units ${money(p.revenuePkr)}`).join("; ")}.`);
    lines.push(`Top customers: ${s.report.topCustomers.slice(0, 5).map((c) => `${c.customer} ${c.orders} orders ${money(c.revenuePkr)}`).join("; ")}.`);
  }
  lines.push(`Next: ${s.nextStep}`);
  return lines.join("\n");
}
