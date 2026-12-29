import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type McpServer,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { BillingUnavailableError, createCheckout, createPortal, getPlan, planStatus, upgradeLinksOn } from "./billing";
import { argumentsHash, type ConfirmationState } from "./confirm";
import { PLAN_IDS } from "./plans";
import { NEEDS_WRITE } from "./scopes";
import type { TenantContext } from "./tenant";
import { adminsOnly, toolError, toolFailure } from "./tool-errors";
import { WIDGETS } from "./widgets";

// Step 20: the two billing tools (BILLING.md section 6).
//   get_my_plan   the company's plan and this month's usage, with a widget. No
//                 checkout inside it: only a link that opens outside the chat.
//   upgrade_plan  owners and admins: opens Stripe Checkout OUTSIDE the chat through a
//                 URL-mode elicitation (a plain link for clients without one). The
//                 plan changes only when Stripe's signed webhook says it was paid.
// Both cost 0 units (src/plans.ts), so a company at its limit can still use them.

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// It writes a Checkout record and opens Stripe's page; nothing is charged until the
// user pays there, so it isn't destructive. Each call makes a new Checkout session.
const OPENS_CHECKOUT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

const planStatusOutput = z.object({
  plan: z.enum(PLAN_IDS).describe("The company's plan: free, pro or team."),
  planName: z.string(),
  priceUsd: z.number().describe("The plan's monthly price in US dollars."),
  status: z.string().describe("Stripe's subscription status, or none for a company that has never paid."),
  month: z.string().describe("The usage month, YYYY-MM (UTC)."),
  unitsUsed: z.number().int(),
  unitsLimit: z.number().int(),
  unitsLeft: z.number().int(),
  resetsAt: z.string().describe("When the month's units start again (UTC)."),
  upgradeUrl: z.union([z.string().describe("The billing page, outside the chat"), z.null().describe("No upgrade link in this build")]),
  plans: z.array(z.object({ id: z.enum(PLAN_IDS), name: z.string(), priceUsd: z.number(), units: z.number().int() })),
});

const upgradeInput = z.strictObject({
  plan: z.enum(["pro", "team"]).describe("The plan to upgrade to: pro (2,000 units a month, $19) or team (10,000 units a month, $49)."),
});

/** Does the client say it can open a link for the user (URL-mode elicitation)? */
function clientCanOpenUrl(ctx: ServerContext, mcp: McpServer): boolean {
  const envelope = (ctx.mcpReq as { envelope?: Record<string, unknown> }).envelope;
  const perRequest = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { url?: unknown } } | undefined;
  const elicitation = perRequest ? perRequest.elicitation : mcp.server.getClientCapabilities()?.elicitation;
  return (elicitation as { url?: unknown } | undefined)?.url !== undefined;
}

function describeStatus(s: z.infer<typeof planStatusOutput>): string {
  const lines = [
    `Plan: ${s.planName}${s.priceUsd ? ` ($${s.priceUsd} a month)` : ""}${s.status !== "none" ? `, subscription ${s.status}` : ""}.`,
    `Usage in ${s.month}: ${s.unitsUsed} of ${s.unitsLimit} units, ${s.unitsLeft} left. The units start again on ${s.resetsAt.slice(0, 10)} (UTC).`,
    ...(s.plans.length === 0 ? [] : [`Plans: ${s.plans.map((p) => `${p.name} ${p.units.toLocaleString("en-US")} units a month (${p.priceUsd ? `$${p.priceUsd}` : "free"})`).join("; ")}.`]),
  ];
  if (s.upgradeUrl) lines.push(`To upgrade, an owner or admin opens ${s.upgradeUrl} (Stripe's checkout opens there, outside the chat), or asks here to upgrade.`);
  return lines.join("\n");
}

export function registerBillingTools(server: McpServer, tenant: TenantContext, deps: { codec: RequestStateCodec<ConfirmationState> }): void {
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "My plan and usage (billing, limits, units left this month)",
      description:
        "Shows the company's Stockroom plan (Free, Pro or Team), how many units it has used this month and how many are left, when they reset" + (upgradeLinksOn() ? ", and the plans on offer. " : ". ") +
        "Use it when the user asks about their plan, billing, usage, limits or why a call was refused for the plan limit. Every tool call costs units: most 1, searches 2, a report 1 per month it covers, an import 1 per 50 rows. " +
        "It never takes payment.",
      inputSchema: z.strictObject({}),
      outputSchema: planStatusOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.myPlan.uri } },
    },
    async () => {
      const status = await planStatus(tenant);
      return { content: [{ type: "text", text: describeStatus(status) }], structuredContent: status };
    },
  );

  // A ChatGPT-listed build may not promote upgrades or link to checkout (OpenAI's
  // plugin guidelines 5.1), so UPGRADE_LINKS=off leaves this tool out entirely.
  if (!upgradeLinksOn()) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan (Stripe checkout, outside the chat)",
      description:
        "Starts an upgrade of the company's Stockroom plan to Pro or Team: opens Stripe's own checkout page outside the chat, where the user pays. " +
        "Never ask for card details in the chat. The plan changes only once Stripe confirms the payment; afterwards call get_my_plan to check. " +
        "If the company already pays, it opens Stripe's billing portal instead, to change or cancel the plan. Owners and admins only.",
      inputSchema: upgradeInput,
      annotations: OPENS_CHECKOUT,
      // It starts a payment that changes the plan, so the token must allow changes.
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ plan }, ctx) => {
      const forbidden = adminsOnly(tenant, "change the company's plan");
      if (forbidden) {
        console.warn(JSON.stringify({ event: "upgrade_refused", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, reason: "not_admin" }));
        return forbidden;
      }
      const argsHash = await argumentsHash({ plan });

      // The retry after the link was shown: report what the user did. Nothing else
      // happens here: only Stripe's webhook changes the plan.
      const state = ctx.mcpReq.requestState<ConfirmationState>();
      if (state !== undefined) {
        if (typeof state !== "object" || state.tool !== "upgrade_plan" || state.args !== argsHash) {
          return toolError("This answer belongs to a different upgrade. Ask again with the plan you want.");
        }
        const answer = inputResponse(ctx.mcpReq.inputResponses, "checkout");
        const opened = answer.kind === "elicit" && answer.action === "accept";
        return {
          content: [
            {
              type: "text",
              text: opened
                ? "Stripe's page was opened outside the chat. The plan changes only once Stripe confirms the payment (test mode: card 4242 4242 4242 4242). Call get_my_plan in a minute to check."
                : "The user didn't open Stripe's page, so nothing changed. The plan stays as it is.",
            },
          ],
        };
      }

      try {
        const current = await getPlan(tenant);
        // Already paying: changes and cancellations go through Stripe's portal.
        const portal = current.plan === "free" ? null : await createPortal(tenant);
        const target = portal ?? (await createCheckout(tenant, plan)).url;
        const what = portal
          ? `Your company is on the ${current.plan === "pro" ? "Pro" : "Team"} plan already. Stripe's billing portal opens outside the chat, to change or cancel it.`
          : `Stripe's checkout for the ${plan === "pro" ? "Pro plan ($19 a month, 2,000 units)" : "Team plan ($49 a month, 10,000 units)"} opens outside the chat. Pay there, never in the chat.`;

        if (clientCanOpenUrl(ctx, server)) {
          return inputRequired({
            inputRequests: { checkout: inputRequired.elicitUrl({ message: what, url: target }) },
            requestState: await deps.codec.mint({ tool: "upgrade_plan", args: argsHash }, ctx),
          });
        }
        // The fallback: the same page as a link the user opens themselves.
        return {
          content: [
            {
              type: "text",
              text: `${what} Give the user this link to open in their browser: ${target} . The plan changes only once Stripe confirms the payment; afterwards call get_my_plan.`,
            },
          ],
        };
      } catch (error) {
        if (error instanceof BillingUnavailableError) return toolError(`${error.message} Nothing was charged.`);
        return toolFailure("upgrade_plan", tenant, error);
      }
    },
  );
}
