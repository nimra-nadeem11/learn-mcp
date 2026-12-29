import type { CallToolResult, InputRequiredResult, McpServer, RequestStateCodec, ServerContext } from "@modelcontextprotocol/server";
import { billingPageUrl, getPlan, planTable, upgradeLinksOn } from "./billing";
import { confirmFirst, type ConfirmationState } from "./confirm";
import { CONFIRM_SHARE, monthOf, resetsAt, unitsFor } from "./plans";
import type { TenantContext } from "./tenant";
import { toolError } from "./tool-errors";
import { companyMeter } from "./user-state";

// Step 20: the plan check on EVERY tool call (BILLING.md section 3), the way
// auditEveryTool (src/audit.ts) adds an audit line to every call: by wrapping
// registerTool, so no tool can be added without it. The model, the tool
// descriptions and the widgets play no part in it.
//
// Before a tool runs:
//   1. work out what the call costs, in units (src/plans.ts);
//   2. if it is a large share of the plan's month (10% or more), ask the user first
//      with a form that states the units (step 16's sealed confirmation);
//   3. take the units from the company's meter (a Durable Object, one call at a time),
//      or stop with a clear message if they don't fit. A refused call costs nothing.

export interface MeterDeps {
  codec: RequestStateCodec<ConfirmationState>;
  mcp: McpServer;
}

function upgradeLine(): string {
  return upgradeLinksOn()
    ? `An owner or admin of the company can upgrade at ${billingPageUrl()} (it opens Stripe's checkout page outside the chat, in the browser), or ask here to upgrade the plan.`
    : "An owner or admin of the company can change the plan.";
}

const dateOnly = (iso: string) => iso.slice(0, 10);

/** The message at the limit: what happened, the numbers, when it resets, what to do. */
export function limitMessage(p: { planName: string; used: number; limit: number; units: number; resets: string }): string {
  return (
    `Plan limit reached: your company has used ${p.used} of the ${p.limit} units its ${p.planName} plan includes this month, and this call needs ${p.units}. ` +
    `Nothing was done. The units start again on ${dateOnly(p.resets)} (UTC). ${upgradeLine()} ` +
    "Don't retry this call before then: it will be refused the same way. get_my_plan shows the plan and usage."
  );
}

export function meterEveryTool(server: McpServer, tenant: TenantContext, deps: MeterDeps): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  // As in audit.ts: only the handler (the last argument) is replaced.
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) => {
    const name = String(args[0]);
    const handler = args[args.length - 1] as (...a: unknown[]) => unknown;
    args[args.length - 1] = async (...callArgs: unknown[]): Promise<unknown> => {
      // A tool with an input schema gets (arguments, ctx); one without gets (ctx).
      const toolArgs = (callArgs.length > 1 ? callArgs[0] : {}) as Record<string, unknown>;
      const ctx = callArgs[callArgs.length - 1] as ServerContext;
      const units = unitsFor(name, toolArgs ?? {});
      if (units === 0) return handler(...callArgs);

      const now = new Date();
      const month = monthOf(now);
      const plan = await getPlan(tenant);
      const current = planTable()[plan.plan];
      const meter = companyMeter(tenant);

      // A large share asks first. Not if it can't fit anyway: then the user hears
      // about the limit, not a question whose yes would be refused.
      if (units >= CONFIRM_SHARE * current.units) {
        const used = await meter.usage(month);
        if (used + units <= current.units) {
          const unconfirmed: CallToolResult | InputRequiredResult | undefined = await confirmFirst({
            tenant,
            ctx,
            mcp: deps.mcp,
            codec: deps.codec,
            tool: name,
            args: toolArgs ?? {},
            summary:
              `This call uses ${units} of your company's ${current.units} monthly units on the ${current.name} plan ` +
              `(${Math.round((units / current.units) * 100)}%); ${current.units - used} are left this month.`,
            typeToConfirm: "USE",
          });
          if (unconfirmed) return unconfirmed;
        }
      }

      const taken = await meter.take(month, units, current.units);
      if (!taken.allowed) {
        console.warn(JSON.stringify({ event: "plan_limit_reached", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, tool: name, plan: current.id, used: taken.used, limit: taken.limit, units }));
        return toolError(limitMessage({ planName: current.name, used: taken.used, limit: taken.limit, units, resets: resetsAt(now) }));
      }
      return handler(...callArgs);
    };
    return register(...args);
  };
}
