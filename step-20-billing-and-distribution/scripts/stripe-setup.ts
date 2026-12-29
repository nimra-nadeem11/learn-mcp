// Sets up Stockroom's plans in YOUR Stripe account, in TEST MODE only (step 20,
// BILLING.md). Run it once, from this folder:
//
//   node --env-file=.dev.vars scripts/stripe-setup.ts [--webhook-url https://<worker>/stripe/webhook]
//
// It reads STRIPE_SECRET_KEY from .dev.vars (you type it there yourself; this script
// refuses anything but a test-mode key) and:
//   1. creates the Pro ($19 a month) and Team ($49 a month) prices, unless prices with
//      the lookup keys stockroom_pro_monthly and stockroom_team_monthly exist already,
//      and prints their IDs: put them in cloudflare.config.ts (they are not secrets);
//   2. with --webhook-url, creates the webhook endpoint for the three events the server
//      uses, unless one for that URL exists, and saves its signing secret (whsec_...)
//      straight into .dev.vars as STRIPE_WEBHOOK_SECRET, WITHOUT printing it;
//   3. turns on Stripe's customer portal (change or cancel a plan) for test mode.
// Nothing here charges anyone.

import { readFile, writeFile } from "node:fs/promises";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!/^(sk|rk)_test_/.test(key)) {
  console.error("STRIPE_SECRET_KEY in .dev.vars must be a Stripe TEST-mode key (sk_test_... or rk_test_...). Nothing was done.");
  process.exit(1);
}

async function stripe<T>(method: "GET" | "POST", path: string, form: Record<string, string> = {}): Promise<T> {
  const query = method === "GET" ? `?${new URLSearchParams(form)}` : "";
  const response = await fetch(`https://api.stripe.com/v1/${path}${query}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    body: method === "POST" ? new URLSearchParams(form).toString() : undefined,
  });
  const data = (await response.json()) as T & { error?: { type?: string; message?: string } };
  if (!response.ok) throw new Error(`Stripe ${path}: ${data.error?.type ?? response.status} ${data.error?.message ?? ""}`);
  return data;
}

const PLANS = [
  { lookup: "stockroom_pro_monthly", name: "Stockroom Pro", cents: 1900, units: "2,000" },
  { lookup: "stockroom_team_monthly", name: "Stockroom Team", cents: 4900, units: "10,000" },
];

// 1. The prices.
const existing = await stripe<{ data: { id: string; lookup_key: string }[] }>("GET", "prices", {
  "lookup_keys[0]": PLANS[0]!.lookup,
  "lookup_keys[1]": PLANS[1]!.lookup,
});
for (const plan of PLANS) {
  let price = existing.data.find((p) => p.lookup_key === plan.lookup);
  if (!price) {
    price = await stripe<{ id: string; lookup_key: string }>("POST", "prices", {
      currency: "usd",
      unit_amount: String(plan.cents),
      "recurring[interval]": "month",
      lookup_key: plan.lookup,
      "product_data[name]": plan.name,
    });
    console.log(`Created ${plan.name}: ${price.id}`);
  } else {
    console.log(`${plan.name} already exists: ${price.id}`);
  }
}
console.log("Put these price IDs in cloudflare.config.ts (stripePricePro and stripePriceTeam).");

// 2. The webhook endpoint.
const at = process.argv.indexOf("--webhook-url");
const webhookUrl = at > 0 ? process.argv[at + 1] : undefined;
if (webhookUrl) {
  if (!/^https:\/\/[^/]+\/stripe\/webhook$/.test(webhookUrl)) {
    console.error("--webhook-url must look like https://<your-worker>/stripe/webhook. The endpoint was not created.");
    process.exit(1);
  }
  const endpoints = await stripe<{ data: { id: string; url: string }[] }>("GET", "webhook_endpoints", { limit: "100" });
  if (endpoints.data.some((e) => e.url === webhookUrl)) {
    console.log("A webhook endpoint for that URL exists already; its secret was not changed. (To start again, delete it in Stripe's dashboard and run this once more.)");
  } else {
    const created = await stripe<{ id: string; secret: string }>("POST", "webhook_endpoints", {
      url: webhookUrl,
      "enabled_events[0]": "checkout.session.completed",
      "enabled_events[1]": "customer.subscription.updated",
      "enabled_events[2]": "customer.subscription.deleted",
      description: "Stockroom step 20 (test mode)",
    });
    const vars = await readFile(".dev.vars", "utf8");
    const line = `STRIPE_WEBHOOK_SECRET=${created.secret}`;
    const next = /^STRIPE_WEBHOOK_SECRET=.*$/m.test(vars) ? vars.replace(/^STRIPE_WEBHOOK_SECRET=.*$/m, line) : `${vars.trimEnd()}\n${line}\n`;
    await writeFile(".dev.vars", next);
    console.log(`Created webhook endpoint ${created.id}; its signing secret is saved in .dev.vars (not shown).`);
  }
}

// 3. The customer portal (test mode needs a saved configuration before it can open).
try {
  await stripe("POST", "billing_portal/configurations", {
    "business_profile[headline]": "Stockroom: change or cancel your plan",
    "features[subscription_cancel][enabled]": "true",
    "features[subscription_cancel][mode]": "immediately",
    "features[payment_method_update][enabled]": "true",
    "features[invoice_history][enabled]": "true",
  });
  console.log("Customer portal turned on (cancel immediately, update card, invoices).");
} catch (error) {
  console.log(`The customer portal wasn't set up (${(error as Error).message.split(":")[0]}). Turn it on in Stripe's dashboard: Settings, Billing, Customer portal.`);
}
