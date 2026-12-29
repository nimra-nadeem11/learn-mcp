import { WorkflowEntrypoint, env, exports, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { z } from "zod";
import { getSettings } from "./settings";
import { poForWorkflow, workflowMove, type PoStatus } from "./purchase-orders";
import { forTenant, resolveRoute } from "./router";
import { currentRole, tenantEnvelope, tenantEnvelopeSchema, type TenantContext, type TenantEnvelope } from "./tenant";
import type { Tx } from "./db";

// Extra: the purchase order approval job, a Cloudflare Workflow (NOTES.md).
//
// A submitted PO can wait days for a manager and then a week for the supplier. No
// request can wait that long, and nothing may be kept in a Worker's memory, so one
// durable Workflow run per PO does the waiting:
//
//   1. pending_approval: wait for a manager, one day at a time. Each day without a
//      decision adds an approval_reminder to the PO's timeline; after the company's
//      approval_wait_days the PO expires.
//   2. approved: re-check, in the database, that the approver is STILL a manager and
//      the person who submitted it is STILL a member (either may have been removed
//      since), then mark it sent. Otherwise it is refused, with the reason.
//   3. sent: wait for the delivery until the supplier's lead time plus the company's
//      grace days, then mark it overdue and keep waiting up to 30 more days.
//
// The database is the truth. The tools change the PO first, then send the run a
// "po-changed" event as a nudge to look again; the run never trusts what the event
// says. If an event is lost, the next day's check finds the change anyway.
//
// Durable execution: each step.do saves its result, and a run that restarts replays
// finished steps from their saved results. So step names are fixed (a day number,
// never a time), every write happens inside a step, and every write is conditional on
// the PO's current status (workflowMove), so a step run twice changes nothing twice.

/** The event every tool sends after changing a PO: "look again". */
export const PO_CHANGED_EVENT = "po-changed";
/** The longest the run waits for a delivery after it is overdue. */
const OVERDUE_WAIT_DAYS = 30;

/** Every database step: 3 more tries, 10, 20 then 40 seconds apart, and at most a minute each. */
const DB_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" };

export const poParamsSchema = z.strictObject({
  tenant: tenantEnvelopeSchema,
  runId: z.uuid(),
  poNo: z.number().int().positive(),
});
export type PoParams = z.infer<typeof poParamsSchema>;

type Outcome = { status: PoStatus | "gone"; reason?: string };

/** A transaction in the PO's company, outside any request. */
async function inCompany<T>(tenant: TenantEnvelope, work: (tx: Tx) => Promise<T>): Promise<T> {
  const route = await resolveRoute(tenant.orgId);
  return forTenant({ orgId: tenant.orgId, database: route.database }, work);
}

/** IDs and codes only, never a PO's contents. */
function logRun(event: string, p: PoParams, extra: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, requestId: p.tenant.requestId, orgId: p.tenant.orgId, runId: p.runId, poNo: p.poNo, ...extra }));
}

/**
 * The PurchaseOrderApproval Workflow. Declared in cloudflare.config.ts with
 * exports.workflow, and started through `exports.PurchaseOrderApproval`: this
 * Worker's own class, so it needs no bindings.workflow entry.
 */
export class PurchaseOrderApproval extends WorkflowEntrypoint<Env, PoParams> {
  async run(event: Readonly<WorkflowEvent<PoParams>>, step: WorkflowStep): Promise<Outcome> {
    // A run's params are fixed when it is created, so checking them outside a step
    // gives the same answer on every replay. Wrong params will never work: stop.
    const p = poParamsSchema.parse(event.payload);
    const read = (name: string) => step.do(name, DB_STEP, () => inCompany(p.tenant, async (tx) => (await poForWorkflow(tx, p.tenant.orgId, p.runId)) ?? null));
    const settings = await step.do("read-settings", DB_STEP, () => inCompany(p.tenant, (tx) => getSettings(tx, p.tenant.orgId)));

    // 1. Waiting for a manager.
    let po = await read("read-po");
    for (let day = 1; po?.status === "pending_approval" && day <= settings.approvalWaitDays; day++) {
      const nudged = await this.waitOneDay(step, `wait-approval-${day}`);
      po = await read(`check-approval-${day}`);
      if (po?.status === "pending_approval" && !nudged) {
        const left = settings.approvalWaitDays - day;
        await step.do(`remind-approval-${day}`, DB_STEP, () =>
          inCompany(p.tenant, (tx) =>
            workflowMove(tx, p.tenant.orgId, p.runId, "pending_approval", {
              event: "approval_reminder",
              note: left > 0 ? `Still waiting for a manager. It expires in ${left} day(s).` : "Still waiting for a manager. It expires now.",
            }),
          ),
        );
      }
    }
    if (po?.status === "pending_approval") {
      const reason = `No manager approved it within ${settings.approvalWaitDays} day(s).`;
      await step.do("expire", DB_STEP, () => inCompany(p.tenant, (tx) => workflowMove(tx, p.tenant.orgId, p.runId, "pending_approval", { to: "expired", event: "expired", reason })));
      logRun("po_expired", p);
      return { status: "expired", reason };
    }
    if (!po) return { status: "gone" };
    if (po.status !== "approved") {
      // Rejected or cancelled by a person while the run waited: nothing more to do.
      logRun("po_closed_by_person", p, { status: po.status });
      return { status: po.status };
    }

    // 2. Approved: check the people behind it right now, then send it.
    const approvedBy = po.approved_by;
    const submittedBy = po.submitted_by;
    const authority = await step.do("check-authority", DB_STEP, async () => {
      const approverRole = approvedBy && approvedBy !== "auto" ? ((await currentRole(env.DB, approvedBy, p.tenant.orgId)) ?? "none") : "auto";
      const submitterRole = submittedBy ? ((await currentRole(env.DB, submittedBy, p.tenant.orgId)) ?? "none") : "none";
      return { approverRole, submitterRole };
    });
    let refusal: string | null = null;
    if (authority.submitterRole === "none") refusal = "Not sent: the person who submitted it is no longer a member of the company.";
    else if (authority.approverRole !== "auto" && authority.approverRole !== "admin") {
      refusal = "Not sent: the manager who approved it is no longer a manager of the company. Submit a new order for approval.";
    }
    if (refusal) {
      const reason = refusal;
      await step.do("refuse", DB_STEP, () => inCompany(p.tenant, (tx) => workflowMove(tx, p.tenant.orgId, p.runId, "approved", { to: "refused", event: "refused", reason })));
      logRun("po_refused", p, authority);
      return { status: "refused", reason };
    }
    // Stockroom sends no email yet (a known limit in NOTES.md): "sent" means the order
    // is final and the user passes it to the supplier, whose contact the PO card shows.
    const sent = await step.do("send", DB_STEP, () =>
      inCompany(p.tenant, (tx) => workflowMove(tx, p.tenant.orgId, p.runId, "approved", { to: "sent", event: "sent", note: "Final: pass it to the supplier." })),
    );
    if (!sent) {
      po = await read("check-after-send");
      if (po?.status !== "sent") return { status: po?.status ?? "gone" };
    }
    logRun("po_sent", p);

    // 3. Waiting for the delivery: the lead time plus the grace days, in one wait.
    const dueDays = Math.max(1, po.lead_time_days + settings.deliveryGraceDays);
    await this.waitDays(step, "wait-delivery", dueDays);
    po = await read("check-delivery");
    if (po?.status !== "sent") return { status: po?.status ?? "gone" };
    await step.do("mark-overdue", DB_STEP, () =>
      inCompany(p.tenant, (tx) => workflowMove(tx, p.tenant.orgId, p.runId, "sent", { event: "overdue", note: `Not received ${dueDays} day(s) after it was sent. Call the supplier.` })),
    );
    logRun("po_overdue", p);
    await this.waitDays(step, "wait-overdue-delivery", OVERDUE_WAIT_DAYS);
    po = await read("check-overdue-delivery");
    if (po?.status === "sent") {
      await step.do("remind-delivery", DB_STEP, () =>
        inCompany(p.tenant, (tx) =>
          workflowMove(tx, p.tenant.orgId, p.runId, "sent", { event: "delivery_reminder", note: `Still not received. Stockroom stops reminding now; record it with receive_purchase_order when it comes, or cancel it.` }),
        ),
      );
    }
    return { status: po?.status ?? "gone" };
  }

  /** Waits up to a day for a nudge. True if one came, false if the day passed. */
  private async waitOneDay(step: WorkflowStep, name: string): Promise<boolean> {
    return this.waitDays(step, name, 1);
  }

  private async waitDays(step: WorkflowStep, name: string, days: number): Promise<boolean> {
    try {
      await step.waitForEvent(name, { type: PO_CHANGED_EVENT, timeout: `${days} days` as `${number} days` });
      return true;
    } catch {
      // waitForEvent throws when the time runs out: that is the normal "no news" case.
      return false;
    }
  }
}

function poWorkflow(): Workflow<PoParams> {
  return exports.PurchaseOrderApproval;
}

/** Starts the run for a just-submitted PO. The caller puts the PO back to draft if this throws. */
export async function startApproval(tenant: TenantContext, poNo: number, runId: string): Promise<void> {
  await poWorkflow().create({ id: runId, params: { tenant: tenantEnvelope(tenant), runId, poNo } });
}

/**
 * Tells the PO's run to look again, after a tool changed the PO. Best effort: the
 * change is already committed, and a run that misses the nudge finds the change at
 * its next daily check, or has already finished.
 */
export async function nudge(tenant: Pick<TenantContext, "orgId" | "requestId">, runId: string | null): Promise<void> {
  if (!runId) return;
  try {
    await (await poWorkflow().get(runId)).sendEvent({ type: PO_CHANGED_EVENT, payload: {} });
  } catch (error) {
    console.warn(JSON.stringify({ event: "po_nudge_failed", requestId: tenant.requestId, orgId: tenant.orgId, runId, error: (error as Error).name }));
  }
}
