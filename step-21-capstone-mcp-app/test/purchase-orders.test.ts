import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { COMPANIES } from "../scripts/seed-my-company.ts";
import { PO_CHANGED_EVENT } from "../src/po-workflow";
import { asRole, setCompany } from "./admin";
import { addMember, connect, removeMember, signUp, type User } from "./helpers";
import { fails, ok, onHand, seededManager, type Seeded } from "./seed";

// Purchase orders and their approval Workflow. The tools run as in Claude; the Worker
// starts each Workflow run through exports, and introspectWorkflow (through the
// test-only PO_WORKFLOW binding in vitest.config.ts) watches those runs, makes their
// waits time out at once, and lets a test wait for a run to finish.

const THRESHOLD = COMPANIES.distributor.settings.approvalThreshold;
const WAIT_DAYS = COMPANIES.distributor.settings.approvalWaitDays;
const SMALL = { supplier: "Lahore Spice House", lines: [{ sku: "SALT-800", quantity: 4 }] }; // 4 x 1,500: under the threshold
const BIG = { supplier: "Karachi Tea Traders", lines: [{ sku: "TEA-950", quantity: 50 }, { sku: "TEA-GRN", quantity: 30 }] };

async function poRow(orgId: string, poNumber: string) {
  return asRole("stockroom_owner", async (c) => {
    await setCompany(c, orgId);
    return (await c.query("SELECT po_id, status, run_id, approved_by, submitted_by FROM purchase_orders WHERE org_id = $1 AND po_no = $2", [orgId, Number(poNumber.slice(3))])).rows[0];
  });
}

/** Polls get_purchase_order until the order reaches one of `statuses`. */
async function untilStatus(token: string, poNumber: string, statuses: string[]) {
  let po = await ok(token, "get_purchase_order", { poNumber });
  for (let i = 0; i < 80 && !statuses.includes(po.status); i++) {
    await new Promise((r) => setTimeout(r, 250));
    po = await ok(token, "get_purchase_order", { poNumber });
  }
  expect(po.status).toBeOneOf(statuses);
  return po;
}

async function staffOf(m: Seeded, name: string, role: "member" | "admin" = "member"): Promise<{ user: User; token: string }> {
  const user = await signUp(name);
  await addMember(user, m.orgId, role);
  return { user, token: await connect(user, m.orgId) };
}

describe("creating a draft", () => {
  let m: Seeded;
  beforeAll(async () => {
    m = await seededManager("PO Drafter");
  });

  it("numbers drafts per company, prices them from the catalog, and orders nothing", async () => {
    const draft = await ok(m.token, "create_purchase_order", { ...BIG, note: "Ramadan stock" });
    expect(draft).toMatchObject({ poNumber: "PO-3", status: "draft", needsManager: true, totalPkr: 50 * 14_400 + 30 * 5_400 });
    expect(draft.timeline.map((e: { kind: string }) => e.kind)).toEqual(["created"]);
    expect(draft.timeline[0].by).toBe("you");
    const other = await seededManager("PO Other Company");
    expect((await ok(other.token, "create_purchase_order", SMALL)).poNumber).toBe("PO-3");
  });

  it("refuses an unknown supplier, an unknown SKU and a repeated SKU, creating nothing", async () => {
    expect(await fails(m.token, "create_purchase_order", { supplier: "Nobody Ltd", lines: [{ sku: "TEA-950", quantity: 1 }] })).toContain("no supplier named");
    expect(await fails(m.token, "create_purchase_order", { supplier: "Karachi Tea Traders", lines: [{ sku: "NOPE-1", quantity: 1 }] })).toContain("No product with SKU NOPE-1");
    expect(await fails(m.token, "create_purchase_order", { supplier: "Karachi Tea Traders", lines: [{ sku: "TEA-950", quantity: 1 }, { sku: "tea-950", quantity: 2 }] })).toContain("once per purchase order");
    expect((await ok(m.token, "list_purchase_orders", { status: "draft" })).matching).toBe(1);
  });

  it("gives every draft its own number when many are created at once", async () => {
    const created = await Promise.all(Array.from({ length: 5 }, () => ok(m.token, "create_purchase_order", SMALL)));
    expect(new Set(created.map((p) => p.poNumber)).size).toBe(5);
  });
});

describe("the approval Workflow", () => {
  let m: Seeded;
  beforeAll(async () => {
    m = await seededManager("PO Approver");
  });

  it("approves a small order automatically, sends it, and adds the delivery to stock", async () => {
    await using runs = await introspectWorkflow(env.PO_WORKFLOW);
    const { poNumber } = await ok(m.token, "create_purchase_order", SMALL);
    const submitted = await ok(m.token, "submit_purchase_order", { poNumber });
    expect(submitted.status).toBeOneOf(["approved", "sent"]);
    const sent = await untilStatus(m.token, poNumber, ["sent"]);
    expect(sent.expectedOn).not.toBeNull();
    expect(sent.timeline.map((e: { kind: string }) => e.kind)).toEqual(["created", "submitted", "auto_approved", "sent"]);

    const before = await onHand(m.orgId, "SALT-800");
    const received = await ok(m.token, "receive_purchase_order", { poNumber });
    expect(received.status).toBe("received");
    expect(await onHand(m.orgId, "SALT-800")).toBe(before + 4);
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "received" });
    // Received once: a second call is refused and adds nothing.
    expect(await fails(m.token, "receive_purchase_order", { poNumber })).toContain("is received");
    expect(await onHand(m.orgId, "SALT-800")).toBe(before + 4);
  }, 60_000);

  it("waits for a manager on a big order; staff can't approve; a manager confirms and it is sent", async () => {
    await using runs = await introspectWorkflow(env.PO_WORKFLOW);
    const { poNumber, totalPkr } = await ok(m.token, "create_purchase_order", BIG);
    expect(totalPkr).toBeGreaterThanOrEqual(THRESHOLD);
    expect((await ok(m.token, "submit_purchase_order", { poNumber })).status).toBe("pending_approval");

    const staff = await staffOf(m, "PO Staff");
    expect(await fails(staff.token, "approve_purchase_order", { poNumber }, true)).toContain("only managers");
    // The first call only asks: nothing changes until the user confirms.
    expect(await fails(m.token, "approve_purchase_order", { poNumber })).toContain("confirmationToken");
    expect((await poRow(m.orgId, poNumber)).status).toBe("pending_approval");

    const approved = await ok(m.token, "approve_purchase_order", { poNumber }, true);
    expect(approved.status).toBeOneOf(["approved", "sent"]);
    await untilStatus(m.token, poNumber, ["sent"]);
    expect((await poRow(m.orgId, poNumber)).approved_by).toBe(m.user.userId);
    expect(await fails(m.token, "approve_purchase_order", { poNumber }, true)).toContain("not waiting for approval");

    // Cancelled after it was sent: the run wakes up and ends.
    expect((await ok(m.token, "cancel_purchase_order", { poNumber, reason: "Supplier out of stock" }, true)).status).toBe("cancelled");
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled" });
  }, 60_000);

  it("reminds the managers each day, then expires the order", async () => {
    await using runs = await introspectWorkflow(env.PO_WORKFLOW);
    await runs.modifyAll(async (w) => {
      for (let day = 1; day <= WAIT_DAYS; day++) await w.forceEventTimeout({ name: `wait-approval-${day}` });
    });
    const { poNumber } = await ok(m.token, "create_purchase_order", BIG);
    await ok(m.token, "submit_purchase_order", { poNumber });
    const expired = await untilStatus(m.token, poNumber, ["expired"]);
    const kinds = expired.timeline.map((e: { kind: string }) => e.kind);
    expect(kinds.filter((k: string) => k === "approval_reminder")).toHaveLength(WAIT_DAYS);
    expect(kinds.at(-1)).toBe("expired");
    expect(expired.closedReason).toContain(`within ${WAIT_DAYS} day(s)`);
    expect(expired.timeline.find((e: { kind: string }) => e.kind === "approval_reminder").by).toBe("Stockroom");
  }, 60_000);

  it("rejects: closed for good, and the run ends", async () => {
    await using runs = await introspectWorkflow(env.PO_WORKFLOW);
    const { poNumber } = await ok(m.token, "create_purchase_order", BIG);
    await ok(m.token, "submit_purchase_order", { poNumber });
    const rejected = await ok(m.token, "reject_purchase_order", { poNumber, reason: "Too much tea" }, true);
    expect(rejected).toMatchObject({ status: "rejected", closedReason: "Too much tea" });
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "rejected" });
    expect(await fails(m.token, "submit_purchase_order", { poNumber })).toContain("is rejected");
  }, 60_000);

  it("marks a sent order overdue when the delivery doesn't come", async () => {
    await using runs = await introspectWorkflow(env.PO_WORKFLOW);
    await runs.modifyAll(async (w) => {
      await w.forceEventTimeout({ name: "wait-delivery" });
      await w.forceEventTimeout({ name: "wait-overdue-delivery" });
    });
    const { poNumber } = await ok(m.token, "create_purchase_order", SMALL);
    await ok(m.token, "submit_purchase_order", { poNumber });
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    const po = await ok(m.token, "get_purchase_order", { poNumber });
    expect(po.status).toBe("sent");
    expect(po.timeline.map((e: { kind: string }) => e.kind)).toEqual(["created", "submitted", "auto_approved", "sent", "overdue", "delivery_reminder"]);
  }, 60_000);
});

describe("authority at run time", () => {
  // The approval is written straight into the database, then the run is nudged, so the
  // test controls exactly who approved it: the run must re-check them before sending.
  async function approvedBy(m: Seeded, approverId: string) {
    const { poNumber } = await ok(m.token, "create_purchase_order", BIG);
    await ok(m.token, "submit_purchase_order", { poNumber });
    const row = await poRow(m.orgId, poNumber);
    await asRole("stockroom_owner", async (c) => {
      await setCompany(c, m.orgId);
      await c.query("UPDATE purchase_orders SET status = 'approved', approved_by = $3, approved_at = now() WHERE org_id = $1 AND po_id = $2", [m.orgId, row.po_id, approverId]);
    });
    await (await env.PO_WORKFLOW.get(row.run_id)).sendEvent({ type: PO_CHANGED_EVENT, payload: {} });
    return poNumber;
  }

  it("refuses to send an order whose approver was demoted since", async () => {
    await using runs = await introspectWorkflow(env.PO_WORKFLOW);
    const m = await seededManager("PO Demotion");
    const demoted = await staffOf(m, "PO Demoted Approver"); // staff now, whatever they were
    const poNumber = await approvedBy(m, demoted.user.userId);
    const refused = await untilStatus(m.token, poNumber, ["refused"]);
    expect(refused.closedReason).toContain("no longer a manager");
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
  }, 60_000);

  it("refuses to send an order whose submitter was removed since", async () => {
    await using runs = await introspectWorkflow(env.PO_WORKFLOW);
    const m = await seededManager("PO Removal");
    const submitter = await staffOf(m, "PO Removed Submitter");
    const { poNumber } = await ok(submitter.token, "create_purchase_order", BIG);
    await ok(submitter.token, "submit_purchase_order", { poNumber });
    await removeMember(submitter.user, m.orgId);
    await ok(m.token, "approve_purchase_order", { poNumber }, true);
    const refused = await untilStatus(m.token, poNumber, ["refused"]);
    expect(refused.closedReason).toContain("no longer a member");
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
  }, 60_000);
});

describe("purchase orders are the company's own", () => {
  it("another company's PO-1 looks exactly like one that doesn't exist", async () => {
    const a = await seededManager("PO Company A");
    const b = await seededManager("PO Company B", "retailer");
    const mine = await ok(a.token, "get_purchase_order", { poNumber: "PO-1" });
    const theirs = await ok(b.token, "get_purchase_order", { poNumber: "PO-1" });
    expect(mine.supplier.name).not.toBe(theirs.supplier.name);
    expect(await fails(b.token, "get_purchase_order", { poNumber: "PO-999" })).toContain("There is no PO-999 in your company");
    expect(await fails(b.token, "create_purchase_order", { supplier: "Karachi Tea Traders", lines: [{ sku: "TEA-950", quantity: 1 }] })).toContain("no supplier named");
  });
});
