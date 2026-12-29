import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { verifyStripeSignature } from "../src/billing";
import { importBatch, type ImportMessage } from "../src/imports";
import { monthOf, unitsFor } from "../src/plans";
import type { ReportParams } from "../src/reports";
import { companyMeter } from "../src/user-state";
import { asRole } from "./admin";
import { BASE, addMember, callConfirmed, callTool, connect, mcpRaw, rpc, signUp, type User } from "./helpers";

// Step 20: billing (BILLING.md). The attacks instruction 5 asks for, each a test that
// must pass before the step is done:
//   - a member who isn't an owner or admin tries to upgrade the company: refused;
//   - a webhook for a Checkout session recorded against company A can't change
//     company B's plan, even when its metadata names B;
//   - the same event delivered twice changes the plan once;
//   - an older event arriving after a newer one doesn't undo it;
//   - twenty tool calls at once can't go past the usage limit;
//   - a cancellation while an import or report is queued stops the work at its next
//     run-time check.
// Stripe's API is the stand-in in test/support/stripe-stub.js; the webhook tests sign
// their events with the test secret, exactly as Stripe signs them.

const WEBHOOK_SECRET = "whsec_test_only_not_used_anywhere_else";
const URL_CLIENT = { elicitation: { url: {} } };
const FORM_CLIENT = { elicitation: { form: {} } };

// `any` on purpose: each test reads only the fields it checks.
async function call(token: string, name: string, args: Record<string, unknown>, client: Record<string, unknown> = {}, retry?: Record<string, unknown>): Promise<any> {
  const response = await mcpRaw(token, "tools/call", { name, arguments: args, ...(retry ?? {}) }, name, client);
  expect(response.status).toBe(200);
  return response.json();
}

const textOf = (reply: any): string => reply.result?.content?.[0]?.text ?? reply.error?.message ?? "";

async function admin(name: string): Promise<{ user: User; token: string; orgId: string }> {
  const user = await signUp(name);
  return { user, token: await connect(user), orgId: user.personalOrgId };
}

/** Fills the company's meter so exactly `left` units are left this month. */
async function leaveUnits(orgId: string, left: number): Promise<void> {
  const limit = Number(env.FREE_PLAN_UNITS);
  await companyMeter({ orgId }).take(monthOf(new Date()), limit - left, limit);
}

async function planRow(orgId: string) {
  return asRole("postgres", async (c) => (await c.query("SELECT plan, status, stripe_subscription_id, plan_event_at FROM company_plans WHERE org_id = $1", [orgId])).rows[0]);
}

async function sessionsOf(orgId: string): Promise<{ session_id: string; plan: string }[]> {
  return asRole("postgres", async (c) => (await c.query("SELECT session_id, plan FROM checkout_sessions WHERE org_id = $1 ORDER BY created_at", [orgId])).rows);
}

/** An admin starts a Checkout (as upgrade_plan does) and gets its recorded session ID. */
async function checkoutFor(a: { token: string; orgId: string }, plan: "pro" | "team" = "pro"): Promise<string> {
  const reply = await call(a.token, "upgrade_plan", { plan });
  expect(reply.result.isError, textOf(reply)).toBeFalsy();
  const sessions = await sessionsOf(a.orgId);
  return sessions[sessions.length - 1]!.session_id;
}

let eventCounter = 0;
function event(type: string, object: Record<string, unknown>, created = Math.floor(Date.now() / 1000)) {
  return { id: `evt_test_${Date.now()}_${++eventCounter}`, object: "event", type, created, data: { object } };
}

async function hex(bytes: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Signs a body as Stripe does: HMAC-SHA256 of "<t>.<raw body>" with the webhook secret. */
async function stripeSignature(body: string, secret = WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000)): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `t=${t},v1=${await hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)))}`;
}

// `any` on purpose, as above.
async function deliver(payload: unknown, signature?: string): Promise<{ status: number; body: any }> {
  const body = JSON.stringify(payload);
  const response = await exports.default.fetch(`${BASE}/stripe/webhook`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "stripe-signature": signature ?? (await stripeSignature(body)) },
    body,
  });
  return { status: response.status, body: await response.json() };
}

// client_reference_id is the company THIS server set on the Checkout (BILLING.md section 6).
const completed = (sessionId: string, sub: string, orgId: string, extra: Record<string, unknown> = {}, created?: number) =>
  event("checkout.session.completed", { id: sessionId, object: "checkout.session", mode: "subscription", client_reference_id: orgId, customer: `cus_${sub.slice(4)}`, subscription: sub, ...extra }, created);

const subscription = (type: "customer.subscription.updated" | "customer.subscription.deleted", sub: string, orgId: string, status: string, price: string, created: number) =>
  event(type, { id: sub, object: "subscription", status, metadata: { org_id: orgId }, customer: `cus_${sub.slice(4)}`, items: { data: [{ price: { id: price } }] } }, created);

/** A company that has paid for Pro through a (stand-in) Checkout and a signed webhook. */
async function proCompany(name: string) {
  const a = await admin(name);
  const sessionId = await checkoutFor(a);
  const sub = `sub_test${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  expect((await deliver(completed(sessionId, sub, a.orgId))).body.outcome).toBe("applied");
  return { ...a, sub };
}

// ------------------------------------------------------------------ units

describe("what a call costs", () => {
  it("counts units by tool and arguments", () => {
    expect(unitsFor("list_orders", {})).toBe(1);
    expect(unitsFor("search_sales_policy", { question: "returns" })).toBe(2);
    expect(unitsFor("start_sales_report", { year: 2026 })).toBe(12);
    expect(unitsFor("generate_sales_report", { fromMonth: "2025-11", toMonth: "2026-02" })).toBe(4);
    const csv = ["date,customer,product,quantity", ...Array.from({ length: 120 }, () => ",A,B,1")].join("\n");
    expect(unitsFor("bulk_import_orders", { csv })).toBe(3);
    // The plan and the upgrade cost nothing, so a company at its limit can still use them.
    expect(unitsFor("get_my_plan", {})).toBe(0);
    expect(unitsFor("upgrade_plan", { plan: "pro" })).toBe(0);
  });
});

// --------------------------------------------------------- the plan check

describe("the plan check on every call", () => {
  it("lets exactly as many of 20 simultaneous calls through as there are units left", async () => {
    const a = await admin("Billing Burst");
    await leaveUnits(a.orgId, 5);
    // All 20 are sent before any answer: the company's meter still takes them one at a time.
    const replies = await Promise.all(Array.from({ length: 20 }, () => callTool(a.token, "list_my_companies", {})));
    const refused = replies.filter((r) => r.result.isError);
    expect(replies.length - refused.length).toBe(5);
    expect(refused).toHaveLength(15);
    expect(await companyMeter({ orgId: a.orgId }).usage(monthOf(new Date()))).toBe(Number(env.FREE_PLAN_UNITS));
  });

  it("stops a call at the limit with a clear, recoverable message and an upgrade link outside the chat", async () => {
    const a = await admin("Billing Limit");
    await leaveUnits(a.orgId, 0);
    const reply = await callTool(a.token, "list_orders", {});
    expect(reply.result.isError).toBe(true);
    const text = textOf(reply);
    expect(text).toContain("Plan limit reached");
    expect(text).toContain("Free plan");
    expect(text).toContain("Nothing was done");
    expect(text).toContain(`${BASE}/billing`);
    expect(text).toMatch(/start again on \d{4}-\d{2}-01/);
  });

  it("still shows the plan and usage at the limit (get_my_plan costs nothing)", async () => {
    const a = await admin("Billing Plan At Limit");
    await leaveUnits(a.orgId, 0);
    const reply = await callTool(a.token, "get_my_plan", {});
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent).toMatchObject({ plan: "free", unitsLeft: 0, upgradeUrl: `${BASE}/billing` });
    expect(reply.result.structuredContent.plans.map((p: { id: string }) => p.id)).toEqual(["free", "pro", "team"]);
  });

  it("counts each company on its own: one company's usage never counts against another's", async () => {
    const a = await admin("Billing Company A");
    const b = await admin("Billing Company B");
    await leaveUnits(a.orgId, 0);
    expect((await callTool(a.token, "list_my_companies", {})).result.isError).toBe(true);
    expect((await callTool(b.token, "list_my_companies", {})).result.isError).toBeFalsy();
    const bPlan = (await callTool(b.token, "get_my_plan", {})).result.structuredContent;
    expect(bPlan.unitsUsed).toBe(1);
  });

  it("asks first, stating the units, before a call that uses 10% or more of the month", async () => {
    const a = await admin("Billing Big Report");
    // Pro's 2,000 units a month: leave 100, so a year report (12 units) is 0.6% of the
    // limit, no question. Then the Free plan's real 30 units, where it is 40%.
    const original = env.FREE_PLAN_UNITS;
    (env as { FREE_PLAN_UNITS: string }).FREE_PLAN_UNITS = "30";
    try {
      const ask = await call(a.token, "start_sales_report", { year: 2026 }, FORM_CLIENT);
      expect(ask.result.resultType).toBe("input_required");
      expect(ask.result.inputRequests.confirm.params.mode).toBe("form");
      expect(ask.result.inputRequests.confirm.params.message).toContain("12 of your company's 30 monthly units");
      expect(await companyMeter({ orgId: a.orgId }).usage(monthOf(new Date()))).toBe(0);

      // Without a form: the two-call fallback, the same seal. Then the units are taken.
      const done = await callConfirmed(a.token, "start_sales_report", { year: 2026 });
      expect(done.result.isError, textOf(done)).toBeFalsy();
      expect(await companyMeter({ orgId: a.orgId }).usage(monthOf(new Date()))).toBe(12);

      // A call that can't fit isn't asked about: it is refused at once.
      await companyMeter({ orgId: a.orgId }).take(monthOf(new Date()), 10, 30);
      const refused = await call(a.token, "start_sales_report", { year: 2025 }, FORM_CLIENT);
      expect(refused.result.isError).toBe(true);
      expect(textOf(refused)).toContain("Plan limit reached");
    } finally {
      (env as { FREE_PLAN_UNITS: string }).FREE_PLAN_UNITS = original;
    }
  }, 60_000);
});

// ---------------------------------------------------------------- upgrading

describe("upgrading from the chat", () => {
  it("refuses a member who isn't an owner or admin, and starts no checkout", async () => {
    const a = await admin("Upgrade Owner");
    const staff = await signUp("Upgrade Staff");
    await addMember(staff, a.orgId, "member");
    const staffToken = await connect(staff, a.orgId);
    const reply = await call(staffToken, "upgrade_plan", { plan: "pro" }, URL_CLIENT);
    expect(reply.result.isError).toBe(true);
    expect(textOf(reply)).toContain("only admins");
    expect(await sessionsOf(a.orgId)).toHaveLength(0);

    // The billing page refuses the member too.
    await staff.browser.fetch("/api/auth/organization/set-active", { method: "POST", json: { organizationId: a.orgId } });
    const page = await staff.browser.fetch("/billing/checkout", { method: "POST", json: { plan: "pro" } });
    expect(page.status).toBe(403);
    expect(await sessionsOf(a.orgId)).toHaveLength(0);
  });

  it("opens Stripe Checkout through a URL-mode elicitation, never a form for card details", async () => {
    const a = await admin("Upgrade Url");
    const reply = await call(a.token, "upgrade_plan", { plan: "team" }, URL_CLIENT);
    expect(reply.result.resultType).toBe("input_required");
    const ask = reply.result.inputRequests.checkout;
    expect(ask.method).toBe("elicitation/create");
    expect(ask.params.mode).toBe("url");
    expect(ask.params.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(ask.params.requestedSchema).toBeUndefined();
    // The session is recorded against THIS company before anyone can pay.
    expect(await sessionsOf(a.orgId)).toEqual([{ session_id: expect.stringMatching(/^cs_test_/), plan: "team" }]);

    // The retry after the user opened the page changes nothing: only the webhook does.
    const after = await call(a.token, "upgrade_plan", { plan: "team" }, URL_CLIENT, { requestState: reply.result.requestState, inputResponses: { checkout: { action: "accept" } } });
    expect(textOf(after)).toContain("changes only once Stripe confirms");
    expect(await planRow(a.orgId)).toBeUndefined();
  });

  it("gives a plain link to a client without URL elicitation", async () => {
    const a = await admin("Upgrade Link");
    const reply = await callTool(a.token, "upgrade_plan", { plan: "pro" });
    expect(reply.result.isError).toBeFalsy();
    expect(textOf(reply)).toMatch(/https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
  });

  it("refuses a billing-page checkout started from another site", async () => {
    const a = await admin("Upgrade Csrf");
    const response = await exports.default.fetch(`${BASE}/billing/checkout`, {
      method: "POST",
      headers: { host: "localhost", origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ plan: "pro" }),
    });
    expect(response.status).toBe(403);
    expect(await sessionsOf(a.orgId)).toHaveLength(0);
  });

  it("thanks a buyer who comes back from Stripe signed out, without showing any company's plan", async () => {
    const back = await exports.default.fetch(`${BASE}/billing?checkout=success`, { headers: { host: "localhost" } });
    expect(back.status).toBe(200);
    const html = await back.text();
    expect(html).toContain("Payment received");
    expect(html).not.toMatch(/units|Pro plan|Team plan/);
  });

  it("with UPGRADE_LINKS=off (a ChatGPT listing) keeps the limits but shows no plans, prices or upgrade", async () => {
    const original = env.UPGRADE_LINKS;
    (env as { UPGRADE_LINKS: string }).UPGRADE_LINKS = "off";
    try {
      const a = await admin("Listing Off");
      const tools = await rpc(a.token, "tools/list", {});
      const names = tools.result.tools.map((t: { name: string }) => t.name);
      expect(names).toContain("get_my_plan");
      expect(names).not.toContain("upgrade_plan");
      const plan = await callTool(a.token, "get_my_plan", {});
      expect(plan.result.structuredContent).toMatchObject({ upgradeUrl: null, plans: [], priceUsd: 0 });
      expect(textOf(plan)).not.toMatch(/\$|checkout|upgrade/i);
      const page = await exports.default.fetch(`${BASE}/billing`, { headers: { host: "localhost" } });
      expect(page.status).toBe(404);
    } finally {
      (env as { UPGRADE_LINKS: string }).UPGRADE_LINKS = original;
    }
  });
});

// ------------------------------------------------------------------ webhook

describe("the Stripe webhook", () => {
  it("refuses an event without a valid signature, or signed over different bytes", async () => {
    const payload = completed("cs_test_nobody", "sub_test_nobody", "nobody");
    expect((await deliver(payload, "t=1,v1=00")).status).toBe(400);
    expect((await deliver(payload, await stripeSignature(JSON.stringify(payload), "whsec_wrong"))).status).toBe(400);
    // Parsing and re-serializing changes the bytes, so the signature must be on the raw body.
    const signedPretty = await stripeSignature(JSON.stringify(payload, null, 2));
    expect((await deliver(payload, signedPretty)).status).toBe(400);
    // An old signature (outside 5 minutes) is refused too.
    const raw = JSON.stringify(payload);
    expect(await verifyStripeSignature(raw, await stripeSignature(raw, WEBHOOK_SECRET, 1_000), WEBHOOK_SECRET)).toBe(false);
  });

  it("never lets an event for company A's session change company B, whatever company it names", async () => {
    const a = await admin("Webhook Company A");
    const b = await admin("Webhook Company B");
    const sessionId = await checkoutFor(a, "pro");
    // A's session, but the event names B: B has no such session, so nothing changes anywhere.
    const forged = await deliver(completed(sessionId, "sub_testcrossAB", b.orgId, { metadata: { org_id: b.orgId } }));
    expect(forged).toEqual({ status: 200, body: { received: true, outcome: "unknown_company" } });
    expect(await planRow(a.orgId)).toBeUndefined();
    expect(await planRow(b.orgId)).toBeUndefined();

    // The real event for A's session upgrades A only, and shows on the very next call (the cache was emptied).
    expect((await deliver(completed(sessionId, "sub_testcrossAB", a.orgId))).body.outcome).toBe("applied");
    expect(await planRow(a.orgId)).toMatchObject({ plan: "pro", status: "active", stripe_subscription_id: "sub_testcrossAB" });
    expect(await planRow(b.orgId)).toBeUndefined();
    expect((await callTool(a.token, "get_my_plan", {})).result.structuredContent).toMatchObject({ plan: "pro", unitsLimit: 2000 });
    expect((await callTool(b.token, "get_my_plan", {})).result.structuredContent).toMatchObject({ plan: "free" });

    // And A's subscription can't be cancelled "for" B, or B's plan touched through it.
    const later = Math.floor(Date.now() / 1000) + 5;
    expect((await deliver(subscription("customer.subscription.deleted", "sub_testcrossAB", b.orgId, "canceled", "price_test_pro", later))).body.outcome).toBe("unknown_company");
    expect(await planRow(a.orgId)).toMatchObject({ plan: "pro" });
  });

  it("ignores a session the server never created, whatever it says", async () => {
    const b = await admin("Webhook Unknown");
    const result = await deliver(completed("cs_test_neverCreated", "sub_test_never", b.orgId));
    expect(result.body.outcome).toBe("unknown_company");
    expect(await planRow(b.orgId)).toBeUndefined();
  });

  it("applies the same event once, however many times it is delivered", async () => {
    const a = await admin("Webhook Twice");
    const sessionId = await checkoutFor(a, "pro");
    const payload = completed(sessionId, "sub_testtwice1", a.orgId);
    const outcomes = await Promise.all([deliver(payload), deliver(payload)]);
    expect(outcomes.map((o) => o.body.outcome).sort()).toEqual(["applied", "duplicate"]);
    expect((await deliver(payload)).body.outcome).toBe("duplicate");
    const recorded = await asRole("postgres", async (c) => (await c.query("SELECT count(*)::int AS n FROM stripe_events WHERE event_id = $1", [payload.id])).rows[0].n);
    expect(recorded).toBe(1);
  });

  it("doesn't let an older event that arrives late undo a newer one", async () => {
    const a = await proCompany("Webhook Order");
    const now = Math.floor(Date.now() / 1000);
    // The cancellation (newer) arrives first, then an "active" update made before it.
    expect((await deliver(subscription("customer.subscription.deleted", a.sub, a.orgId, "canceled", "price_test_pro", now + 20))).body.outcome).toBe("applied");
    expect((await deliver(subscription("customer.subscription.updated", a.sub, a.orgId, "active", "price_test_team", now + 10))).body.outcome).toBe("stale");
    expect(await planRow(a.orgId)).toMatchObject({ plan: "free", status: "canceled" });
    // A genuinely newer change still applies.
    expect((await deliver(subscription("customer.subscription.updated", a.sub, a.orgId, "active", "price_test_team", now + 30))).body.outcome).toBe("applied");
    expect(await planRow(a.orgId)).toMatchObject({ plan: "team" });
  });

  it("follows a cancellation in Stripe: the company is back on Free", async () => {
    const a = await proCompany("Webhook Cancel");
    expect((await callTool(a.token, "get_my_plan", {})).result.structuredContent.plan).toBe("pro");
    await deliver(subscription("customer.subscription.deleted", a.sub, a.orgId, "canceled", "price_test_pro", Math.floor(Date.now() / 1000) + 5));
    expect((await callTool(a.token, "get_my_plan", {})).result.structuredContent).toMatchObject({ plan: "free", status: "canceled" });
  });
});

// ------------------------------------------------ cancellations and queued work

describe("a cancellation stops queued work", () => {
  const GOOD = ",Rehman Traders,Black Tea 950g,2";

  it("stops an import's remaining batches once the plan is cancelled", async () => {
    const a = await proCompany("Cancel Import");
    await asRole("stockroom_owner", async (c) => {
      const { seedCompany } = await import("../scripts/seed-my-company.ts");
      await seedCompany(c, a.orgId);
    });
    const importId = crypto.randomUUID();
    await asRole("postgres", (c) => c.query("INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, $2, $3, 4)", [a.orgId, importId, a.user.userId]));
    const message = (batch: number, rows: [number, string][]): ImportMessage => ({
      tenant: { orgId: a.orgId, userId: a.user.userId, requestId: crypto.randomUUID() },
      importId,
      batch,
      rows: rows.map(([row, line]) => ({ row, fields: line.split(",") })),
      plan: "pro",
    });
    await importBatch(message(1, [[2, GOOD], [3, GOOD]]));
    await deliver(subscription("customer.subscription.deleted", a.sub, a.orgId, "canceled", "price_test_pro", Math.floor(Date.now() / 1000) + 5));
    await importBatch(message(2, [[4, GOOD], [5, GOOD]]));
    const row = await asRole("postgres", async (c) => (await c.query("SELECT status, stopped_reason FROM imports WHERE org_id = $1 AND import_id = $2", [a.orgId, importId])).rows[0]);
    expect(row).toEqual({ status: "refused", stopped_reason: expect.stringContaining("plan changed") });
    const saved = await asRole("postgres", async (c) => Number((await c.query("SELECT count(*) AS n FROM orders WHERE org_id = $1 AND import_id = $2", [a.orgId, importId])).rows[0].n));
    expect(saved).toBe(2);
  }, 60_000);

  it("stops a report run started on Pro once the company is back on Free", async () => {
    const a = await proCompany("Cancel Report");
    await deliver(subscription("customer.subscription.deleted", a.sub, a.orgId, "canceled", "price_test_pro", Math.floor(Date.now() / 1000) + 5));
    const runId = crypto.randomUUID();
    await asRole("postgres", (c) =>
      c.query("INSERT INTO reports (org_id, run_id, started_by, year, from_month, to_month) VALUES ($1, $2, $3, 2026, '2026-01-01', '2026-12-01')", [a.orgId, runId, a.user.userId]),
    );
    const params: ReportParams = { tenant: { orgId: a.orgId, userId: a.user.userId, requestId: crypto.randomUUID() }, runId, fromMonth: "2026-01", toMonth: "2026-12", plan: "pro" };
    await using runs = await introspectWorkflow(env.REPORT_WORKFLOW);
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    const row = await asRole("postgres", async (c) => (await c.query("SELECT status, stopped_reason FROM reports WHERE org_id = $1 AND run_id = $2", [a.orgId, runId])).rows[0]);
    expect(row).toEqual({ status: "cancelled", stopped_reason: expect.stringContaining("plan changed") });
  }, 60_000);
});
