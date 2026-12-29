import { env } from "cloudflare:workers";
import { z } from "zod";
import { getAuth } from "./auth-instance";
import { BillingUnavailableError, createCheckout, createPortal, getPlan, planStatus, upgradeLinksOn } from "./billing";
import { page } from "./pages";
import { currentRole } from "./tenant";

// Step 20: /billing, the page OUTSIDE the chat where a company's owner or admin
// upgrades (BILLING.md section 6). The limit message and get_my_plan link here.
//
// It uses the same Better Auth sign-in as the connect pages: the browser that
// connected Claude or ChatGPT is already signed in, with the company it chose. The
// page shows the plan and usage; its buttons ask this Worker for a Stripe Checkout
// (or billing portal) page for THAT company, then the browser goes to Stripe. Card
// details are typed only on Stripe's page.

const planBody = z.strictObject({ plan: z.enum(["pro", "team"]) });

interface Caller {
  orgId: string;
  userId: string;
  admin: boolean;
}

/** The signed-in person and their chosen company, with their role read from D1 now. */
async function callerOf(request: Request): Promise<Caller | null> {
  const session = await getAuth().api.getSession({ headers: request.headers }).catch(() => null);
  const orgId = (session?.session as { activeOrganizationId?: unknown } | undefined)?.activeOrganizationId;
  if (!session || typeof orgId !== "string") return null;
  const role = await currentRole(env.DB, session.user.id, orgId);
  if (!role) return null;
  return { orgId, userId: session.user.id, admin: role === "admin" };
}

/** A same-site POST only: another site can't make a signed-in browser start a checkout. */
function sameOrigin(request: Request): boolean {
  return request.headers.get("origin") === new URL(env.BETTER_AUTH_URL).origin;
}

export async function billingPage(request: Request): Promise<Response> {
  if (!upgradeLinksOn()) return new Response("Not found", { status: 404 });
  const caller = await callerOf(request);
  const result = new URL(request.url).searchParams.get("checkout");
  if (!caller) {
    // Stripe sends the buyer back here, often in a browser that isn't signed in (the
    // chat app signed in elsewhere). Say what happened without showing any company's
    // plan: the webhook, not this page, changes the plan.
    if (result === "success" || result === "cancelled") {
      return page(
        "Billing",
        result === "success"
          ? `<h1>Payment received</h1><p>Thank you. Stripe is confirming it, and your company's plan changes within a minute. Go back to the chat and ask to see your plan.</p>`
          : `<h1>Checkout cancelled</h1><p>Nothing was charged, and your plan is unchanged. You can go back to the chat.</p>`,
        "",
      );
    }
    return page(
      "Billing",
      `<h1>Stockroom billing</h1><p>Sign in first, in this browser, with the account you use with Stockroom, then open this page again.</p><p><a href="/login">Sign in</a></p>`,
      "",
    );
  }
  const s = await planStatus(caller);
  const note =
    result === "success"
      ? `<p><strong>Thank you.</strong> Stripe is confirming the payment; the plan changes as soon as it does (usually within a minute). Reload this page to see it.</p>`
      : result === "cancelled"
        ? `<p>The checkout was cancelled, so nothing was charged.</p>`
        : "";
  const rows = s.plans
    .map((p) => `<li>${p.name}: ${p.units.toLocaleString("en-US")} units a month, ${p.priceUsd ? `$${p.priceUsd} a month` : "free"}${p.id === s.plan ? " (your plan)" : ""}</li>`)
    .join("");
  const actions = !caller.admin
    ? `<p class="muted">Only an owner or admin of the company can change its plan.</p>`
    : s.plan === "free"
      ? `<button id="pro" type="button">Upgrade to Pro ($19 a month)</button> <button id="team" type="button">Upgrade to Team ($49 a month)</button>`
      : `<button id="portal" type="button">Change or cancel the plan</button>`;
  return page(
    "Billing",
    `<h1>Stockroom billing</h1>${note}
<p>Plan: <strong>${s.planName}</strong>${s.status !== "none" ? ` (subscription ${s.status})` : ""}.</p>
<p>This month (${s.month}): ${s.unitsUsed} of ${s.unitsLimit} units used, ${s.unitsLeft} left. They start again on ${s.resetsAt.slice(0, 10)} (UTC).</p>
<ul>${rows}</ul>${actions}
<p class="muted">Payment happens on Stripe's own page (test mode: card 4242 4242 4242 4242, any future date, any CVC). Stockroom never sees card details.</p>`,
    `
  async function go(path, body) {
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.url) throw new Error(data.error || "Something went wrong (" + response.status + ")");
      location.href = data.url;
    } catch (error) { showError(error); }
  }
  for (const id of ["pro", "team"]) document.getElementById(id)?.addEventListener("click", () => go("/billing/checkout", { plan: id }));
  document.getElementById("portal")?.addEventListener("click", () => go("/billing/portal", {}));`,
  );
}

/** POST /billing/checkout and /billing/portal: answers { url } to go to on Stripe. */
export async function billingAction(request: Request, action: "checkout" | "portal"): Promise<Response> {
  if (!upgradeLinksOn()) return new Response("Not found", { status: 404 });
  if (!sameOrigin(request)) return Response.json({ error: "Open the billing page on this site to change the plan." }, { status: 403 });
  const caller = await callerOf(request);
  if (!caller) return Response.json({ error: "Sign in first, then open the billing page again." }, { status: 401 });
  if (!caller.admin) {
    console.warn(JSON.stringify({ event: "upgrade_refused", orgId: caller.orgId, userId: caller.userId, reason: "not_admin", via: "billing_page" }));
    return Response.json({ error: "Only an owner or admin of the company can change its plan." }, { status: 403 });
  }
  try {
    if (action === "portal") {
      const url = await createPortal(caller);
      return url ? Response.json({ url }) : Response.json({ error: "This company has no paid plan to change yet." }, { status: 409 });
    }
    const body = planBody.safeParse(await request.json().catch(() => null));
    if (!body.success) return Response.json({ error: "Choose the Pro or Team plan." }, { status: 400 });
    if ((await getPlan(caller)).plan !== "free") {
      return Response.json({ error: "This company already pays for a plan. Use “Change or cancel the plan” instead." }, { status: 409 });
    }
    const { url } = await createCheckout(caller, body.data.plan);
    return Response.json({ url });
  } catch (error) {
    if (error instanceof BillingUnavailableError) return Response.json({ error: error.message }, { status: 503 });
    throw error;
  }
}
