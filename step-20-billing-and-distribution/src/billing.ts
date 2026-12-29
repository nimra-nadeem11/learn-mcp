import { env } from "cloudflare:workers";
import { z } from "zod";
import { FREE_PLAN, PLAN_RANK, companyPlanSchema, monthOf, plans, resetsAt, type CompanyPlan, type Plan, type PlanId } from "./plans";
import { forBilling } from "./router";
import { tenantKey, type TenantContext } from "./tenant";
import { companyMeter } from "./user-state";
import type { Tx } from "./db";

// Step 20: plans and payment with Stripe, in TEST MODE only (BILLING.md).
//
// The ONLY file that talks to Stripe and reads the Stripe secrets (rule A5,
// ARCHITECTURE.md). Payment itself never passes through the server or the chat: a
// company's owner or admin is sent to Stripe Checkout's own page, and Stripe tells
// the server afterwards, with a signed webhook, which is the only thing that
// changes a plan.

// ------------------------------------------------------------------ settings

/** The plans, with the Free plan's units from FREE_PLAN_UNITS (30 deployed). */
export function planTable(): Record<PlanId, Plan> {
  const free = Number(env.FREE_PLAN_UNITS);
  return plans(Number.isInteger(free) && free > 0 ? free : 30);
}

/** Off for a ChatGPT-listed build, which may not link to checkout (DISTRIBUTION.md). */
export function upgradeLinksOn(): boolean {
  // A string, not the literal type the config gives it, so a build can turn it off.
  return (env.UPGRADE_LINKS as string) !== "off";
}

/** The page outside the chat where an owner or admin can upgrade. */
export function billingPageUrl(): string {
  return `${env.BETTER_AUTH_URL}/billing`;
}

/** The Stripe price for each paid plan: IDs from the Stripe dashboard, not secrets. */
function priceFor(plan: "pro" | "team"): string {
  return plan === "pro" ? env.STRIPE_PRICE_PRO : env.STRIPE_PRICE_TEAM;
}

function planForPrice(priceId: string | undefined): PlanId | null {
  if (!priceId) return null;
  if (priceId === env.STRIPE_PRICE_PRO) return "pro";
  if (priceId === env.STRIPE_PRICE_TEAM) return "team";
  return null;
}

/** Thrown when Stripe can't be used: no key, a live key, or Stripe said no. */
export class BillingUnavailableError extends Error {}

// ----------------------------------------------------------- the plan, read

const PLAN_CACHE_SECONDS = 60;

async function readPlan(tx: Tx, orgId: string): Promise<CompanyPlan> {
  const { rows } = await tx.query<{ plan: string; status: string }>("SELECT plan, status FROM company_plans WHERE org_id = $1", [orgId]);
  const parsed = companyPlanSchema.safeParse(rows[0]);
  return parsed.success ? parsed.data : FREE_PLAN;
}

/**
 * The company's plan for the per-call check: from a 60-second copy in KV
 * (org:<orgId>:plan), else from Neon. The webhook deletes the copy when the plan
 * changes, so a payment shows on the very next call.
 */
export async function getPlan(ctx: Pick<TenantContext, "orgId">): Promise<CompanyPlan> {
  const key = tenantKey(ctx, "plan");
  const cached = companyPlanSchema.safeParse(await env.SETTINGS_CACHE.get(key, "json").catch(() => null));
  if (cached.success) return cached.data;
  const plan = await forBilling(ctx.orgId, (tx) => readPlan(tx, ctx.orgId));
  await env.SETTINGS_CACHE.put(key, JSON.stringify(plan), { expirationTtl: PLAN_CACHE_SECONDS }).catch(() => {});
  return plan;
}

async function forgetPlan(orgId: string): Promise<void> {
  await env.SETTINGS_CACHE.delete(tenantKey({ orgId }, "plan")).catch(() => {});
}

/**
 * For background work (a queued import, a report run): is the company's plan now
 * LOWER than the plan the work was started on? Read from Neon, never the cache,
 * right before the work goes on. A cancellation since then stops the work.
 */
export async function planDroppedSince(orgId: string, startedOn: PlanId | undefined): Promise<boolean> {
  if (!startedOn || startedOn === "free") return false;
  const now = await forBilling(orgId, (tx) => readPlan(tx, orgId));
  return PLAN_RANK[now.plan] < PLAN_RANK[startedOn];
}

/** Plan, usage and limits, for get_my_plan and the /billing page. */
export interface PlanStatus {
  plan: PlanId;
  planName: string;
  priceUsd: number;
  status: string;
  month: string;
  unitsUsed: number;
  unitsLimit: number;
  unitsLeft: number;
  resetsAt: string;
  upgradeUrl: string | null;
  plans: { id: PlanId; name: string; priceUsd: number; units: number }[];
}

export async function planStatus(ctx: Pick<TenantContext, "orgId">, now = new Date()): Promise<PlanStatus> {
  const [plan, used] = await Promise.all([getPlan(ctx), companyMeter(ctx).usage(monthOf(now))]);
  const table = planTable();
  const current = table[plan.plan];
  return {
    plan: current.id,
    planName: current.name,
    // A listed ChatGPT plugin may not show plans or prices (OpenAI plugin guidelines
    // 5.1), so with upgrade links off the answer has the usage and limit only.
    priceUsd: upgradeLinksOn() ? current.priceUsd : 0,
    status: plan.status,
    month: monthOf(now),
    unitsUsed: used,
    unitsLimit: current.units,
    unitsLeft: Math.max(0, current.units - used),
    resetsAt: resetsAt(now),
    upgradeUrl: upgradeLinksOn() ? billingPageUrl() : null,
    plans: upgradeLinksOn() ? Object.values(table).map(({ id, name, priceUsd, units }) => ({ id, name, priceUsd, units })) : [],
  };
}

// --------------------------------------------------------------- Stripe calls

/** A call to Stripe's API. Tests bind STRIPE_API, a stand-in; deployed, the real one. */
async function stripe<T>(path: string, form: Record<string, string>): Promise<T> {
  const key = env.STRIPE_SECRET_KEY;
  if (!key) throw new BillingUnavailableError("Payments aren't set up on this server yet (no Stripe key).");
  // Test mode only: a live key on a build machine is refused outright (BILLING.md 9).
  if (!/^(sk|rk)_test_/.test(key)) throw new BillingUnavailableError("This server only takes Stripe test-mode keys, and the key it has is not one.");
  const stub = (env as unknown as { STRIPE_API?: Fetcher }).STRIPE_API;
  const doFetch = stub ? stub.fetch.bind(stub) : fetch;
  const response = await doFetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  if (!response.ok) {
    // Stripe's error type only: its message can quote the request.
    const type = ((await response.json().catch(() => ({}))) as { error?: { type?: string } }).error?.type ?? "unknown";
    console.error(JSON.stringify({ event: "stripe_error", path: path.split("/")[0], status: response.status, type }));
    throw new BillingUnavailableError("Stripe didn't accept the request just now. Try again in a minute.");
  }
  return (await response.json()) as T;
}

const sessionSchema = z.object({ id: z.string().regex(/^cs_[A-Za-z0-9_]{1,250}$/), url: z.url() });

/**
 * A Stripe Checkout page for the signed-in company. The caller has checked that the
 * user is an owner or admin. The session ID is recorded against THIS company before
 * anyone can pay, and that record is how the webhook finds the company later.
 */
export async function createCheckout(ctx: Pick<TenantContext, "orgId" | "userId">, plan: "pro" | "team"): Promise<{ url: string; sessionId: string }> {
  const customer = await forBilling(ctx.orgId, async (tx) =>
    (await tx.query<{ stripe_customer_id: string | null }>("SELECT stripe_customer_id FROM company_plans WHERE org_id = $1", [ctx.orgId])).rows[0]?.stripe_customer_id ?? null,
  );
  const raw = await stripe<unknown>("checkout/sessions", {
    mode: "subscription",
    "line_items[0][price]": priceFor(plan),
    "line_items[0][quantity]": "1",
    success_url: `${billingPageUrl()}?checkout=success`,
    cancel_url: `${billingPageUrl()}?checkout=cancelled`,
    // The company, set by THIS server (never by the user). The webhook reads it to know
    // which company to look in, then checks there that the session or subscription is
    // really recorded for that company: a wrong or changed value finds nothing.
    client_reference_id: ctx.orgId,
    "subscription_data[metadata][org_id]": ctx.orgId,
    ...(customer ? { customer } : {}),
  });
  const session = sessionSchema.parse(raw);
  await forBilling(ctx.orgId, (tx) =>
    tx.query("INSERT INTO checkout_sessions (session_id, org_id, plan, created_by) VALUES ($1, $2, $3, $4)", [session.id, ctx.orgId, plan, ctx.userId]),
  );
  console.log(JSON.stringify({ event: "checkout_created", orgId: ctx.orgId, userId: ctx.userId, plan }));
  return { url: session.url, sessionId: session.id };
}

/** Stripe's customer portal, where a paying company changes or cancels its plan. */
export async function createPortal(ctx: Pick<TenantContext, "orgId">): Promise<string | null> {
  const customer = await forBilling(ctx.orgId, async (tx) =>
    (await tx.query<{ stripe_customer_id: string | null }>("SELECT stripe_customer_id FROM company_plans WHERE org_id = $1", [ctx.orgId])).rows[0]?.stripe_customer_id ?? null,
  );
  if (!customer) return null;
  const portal = z.object({ url: z.url() }).parse(await stripe<unknown>("billing_portal/sessions", { customer, return_url: billingPageUrl() }));
  return portal.url;
}

// ------------------------------------------------------------------ webhook

/** Stripe's signature header may be this old at most (Stripe's own default). */
const SIGNATURE_TOLERANCE_SECONDS = 300;

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Equal strings, compared in time that doesn't depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Checks Stripe-Signature (t=<seconds>,v1=<hex HMAC-SHA256>) over the RAW body, the
 * exact bytes Stripe sent: parsing first and turning it back into JSON would change
 * them. Exported for the tests, which sign their own events the same way.
 */
export async function verifyStripeSignature(rawBody: string, header: string | null, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("=") as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !/^\d{1,12}$/.test(t) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - Number(t)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${rawBody}`)));
  return signatures.some((s) => sameText(s, expected));
}

/** Only the fields we use, checked: an event is data from outside. */
const eventSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/),
  type: z.string().max(100),
  created: z.number().int().positive(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
type StripeEvent = z.infer<typeof eventSchema>;

const idOf = (value: unknown, prefix: string): string | null =>
  typeof value === "string" && new RegExp(`^${prefix}_[A-Za-z0-9_]{1,250}$`).test(value) ? value : null;

/** Stripe statuses that end a subscription: the company goes back to Free. */
const ENDED = new Set(["canceled", "unpaid", "incomplete_expired"]);

interface PlanChange {
  plan: PlanId | "from_checkout";
  status: string;
  customer: string | null;
  subscription: string | null;
}

const orgIdOf = (value: unknown): string | null => (typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : null);

/**
 * What this event would change, and the company it CLAIMS to be for: the
 * client_reference_id (a Checkout) or the org_id metadata (a subscription) that this
 * server set when it created the Checkout. applyEvent never trusts the claim alone.
 */
function changeFor(event: StripeEvent): { claimed: string | null; change: PlanChange } | null {
  const o = event.data.object;
  switch (event.type) {
    case "checkout.session.completed": {
      const ref = idOf(o.id, "cs");
      if (!ref || o.mode !== "subscription") return null;
      // The plan comes from OUR record of the session, read in applyEvent.
      return { claimed: orgIdOf(o.client_reference_id), change: { plan: "from_checkout", status: "active", customer: idOf(o.customer, "cus"), subscription: idOf(o.subscription, "sub") } };
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const ref = idOf(o.id, "sub");
      const status = typeof o.status === "string" ? o.status.slice(0, 40) : "unknown";
      if (!ref) return null;
      const items = (o.items as { data?: { price?: { id?: string } }[] } | undefined)?.data;
      const paid = planForPrice(items?.[0]?.price?.id);
      const ended = event.type === "customer.subscription.deleted" || ENDED.has(status);
      if (!ended && !paid) return null; // a price we don't sell: change nothing
      const metadata = o.metadata as Record<string, unknown> | undefined;
      return { claimed: orgIdOf(metadata?.org_id), change: { plan: ended ? "free" : paid!, status: event.type === "customer.subscription.deleted" ? "canceled" : status, customer: idOf(o.customer, "cus"), subscription: ref } };
    }
    default:
      return null;
  }
}

export type WebhookOutcome = "applied" | "duplicate" | "stale" | "ignored" | "unknown_company";

/**
 * Applies one verified event to one company, in one transaction, once:
 *   - the company's billing is locked for the transaction, so two deliveries of
 *     events for the same company are applied one after the other;
 *   - an event ID already recorded does nothing (Stripe delivers at least once);
 *   - an event older than the one that last set the plan is recorded, not applied,
 *     so a late "updated" can't undo a newer cancellation;
 *   - and FIRST, the Checkout session or subscription must be recorded for this
 *     company, read under its row-level security: an event that names another
 *     company, or a session the server never created, finds nothing and changes nothing.
 */
async function applyEvent(orgId: string, event: StripeEvent, change: PlanChange): Promise<WebhookOutcome> {
  return forBilling(orgId, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('billing:' || $1))", [orgId]);
    let plan: PlanId;
    if (change.plan === "from_checkout") {
      const row = (await tx.query<{ plan: PlanId }>("SELECT plan FROM checkout_sessions WHERE org_id = $1 AND session_id = $2", [orgId, event.data.object.id])).rows[0];
      if (!row) return "unknown_company";
      plan = row.plan;
    } else {
      const owned = await tx.query("SELECT 1 FROM company_plans WHERE org_id = $1 AND stripe_subscription_id = $2", [orgId, change.subscription]);
      if (owned.rows.length === 0) return "unknown_company";
      plan = change.plan;
    }
    const seen = await tx.query("SELECT 1 FROM stripe_events WHERE event_id = $1", [event.id]);
    if (seen.rows.length > 0) return "duplicate";

    const current = (await tx.query<{ plan_event_at: string }>("SELECT plan_event_at FROM company_plans WHERE org_id = $1", [orgId])).rows[0];
    const stale = current !== undefined && event.created < Number(current.plan_event_at);
    await tx.query("INSERT INTO stripe_events (event_id, org_id, type, applied) VALUES ($1, $2, $3, $4)", [event.id, orgId, event.type, !stale]);
    if (stale) return "stale";

    await tx.query(
      `INSERT INTO company_plans AS p (org_id, plan, status, stripe_customer_id, stripe_subscription_id, plan_event_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id) DO UPDATE SET
         plan = $2, status = $3,
         stripe_customer_id = COALESCE($4, p.stripe_customer_id),
         stripe_subscription_id = COALESCE($5, p.stripe_subscription_id),
         plan_event_at = $6, updated_at = now()`,
      [orgId, plan, change.status, change.customer, change.subscription, event.created],
    );
    return "applied";
  });
}

/**
 * POST /stripe/webhook. Answers 400 to a bad signature (Stripe shows it in its
 * dashboard), and 200 to everything else it has handled, including events it
 * ignores: a non-2xx would make Stripe send them again for days. A database error
 * throws, so the answer is a 500 and Stripe retries later.
 */
export async function handleStripeWebhook(request: Request): Promise<Response> {
  // The raw text, read once, BEFORE anything parses it.
  const raw = await request.text();
  if (!(await verifyStripeSignature(raw, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET ?? ""))) {
    console.warn(JSON.stringify({ event: "stripe_webhook_bad_signature" }));
    return Response.json({ error: "Invalid signature" }, { status: 400 });
  }
  const parsed = eventSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) return Response.json({ received: true, outcome: "ignored" });
  const event = parsed.data;

  const found = changeFor(event);
  let outcome: WebhookOutcome = "ignored";
  let orgId: string | null = null;
  if (found) {
    orgId = found.claimed;
    outcome = orgId ? await applyEvent(orgId, event, found.change) : "unknown_company";
    if (orgId && outcome === "applied") await forgetPlan(orgId);
  }
  // IDs and the outcome only: never the customer's email or the amount.
  console.log(JSON.stringify({ event: "stripe_webhook", stripeEvent: event.id, type: event.type, orgId, outcome }));
  return Response.json({ received: true, outcome });
}
