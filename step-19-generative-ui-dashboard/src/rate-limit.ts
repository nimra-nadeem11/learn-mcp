import { env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import { toolError } from "./tool-errors";
import { WRITE_LIMIT, userState } from "./user-state";

/**
 * Called first in every tool that changes something (step 11.5). It asks the
 * signed-in user's own UserState object whether they may make another write call,
 * and returns an error the model can act on if not, or undefined to go ahead.
 *
 * The limit is per user per company (the object's name), so one person, or one
 * customer's runaway script, can't use up anyone else's calls.
 */
export async function overWriteLimit(tenant: TenantContext, tool: string) {
  let check;
  try {
    check = await userState(tenant).takeWriteCall();
  } catch (error) {
    // If the limit can't be checked, don't let the write through unchecked (fail closed).
    console.error(JSON.stringify({ event: "write_limit_unavailable", requestId: tenant.requestId, tool, orgId: tenant.orgId, error: (error as Error).name }));
    return toolError("Stockroom couldn't check the change limit just now, so nothing was changed. Wait a few seconds and try the same call again.");
  }
  if (check.allowed) return undefined;
  console.warn(JSON.stringify({ event: "write_rate_limited", requestId: tenant.requestId, tool, orgId: tenant.orgId, userId: tenant.userId, retryAfterSeconds: check.retryAfterSeconds }));
  // Say what happened, that nothing changed, exactly when to try again, and that
  // retrying sooner won't work: the model has no HTTP Retry-After header to read.
  return toolError(
    `Rate limit reached: you have made ${WRITE_LIMIT} changes in the last minute, the most Stockroom allows for one user. Nothing was changed by this ${tool} call. ` +
      `Wait ${check.retryAfterSeconds} seconds (until ${check.retryAt.slice(11, 19)} UTC), then try it again; calls before then will be refused the same way. ` +
      "Tell the user why there is a short wait. Reading tools still work.",
  );
}

/**
 * Step 16: called first in the two search tools, which pay for a Workers AI embedding
 * on every call. 20 a minute per user per company (cloudflare.config.ts, SEARCH_LIMIT).
 */
export async function overSearchLimit(tenant: TenantContext, tool: string) {
  const { success } = await env.SEARCH_LIMIT.limit({ key: tenantObjectName(tenant) });
  if (success) return undefined;
  console.warn(JSON.stringify({ event: "search_rate_limited", requestId: tenant.requestId, tool, orgId: tenant.orgId, userId: tenant.userId }));
  return toolError(`Rate limit reached: Stockroom allows 20 searches a minute for one user, and this ${tool} call was not run. Wait a minute, then try again. Other tools still work.`);
}
