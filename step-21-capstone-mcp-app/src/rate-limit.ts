import { env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import { toolError } from "./tool-errors";

/** Changes one user may make in a minute (cloudflare.config.ts, WRITE_LIMIT). */
export const WRITE_LIMIT = 30;

/**
 * Called in every tool that changes something. Cloudflare counts the calls at the
 * edge, keyed by org:<orgId>:user:<userId> from the verified token, so one person, or
 * one customer's runaway script, can't use up anyone else's allowance. Returns an
 * error the model can act on, or undefined to go ahead.
 *
 * Stockroom Inventory has no Durable Objects (NOTES.md), so this is Cloudflare's
 * rate-limit binding: approximate at the edge, which is enough to stop a runaway loop.
 */
export async function overWriteLimit(tenant: TenantContext, tool: string) {
  let allowed: boolean;
  try {
    ({ success: allowed } = await env.WRITE_LIMIT.limit({ key: tenantObjectName(tenant) }));
  } catch (error) {
    // If the limit can't be checked, don't let the write through unchecked (fail closed).
    console.error(JSON.stringify({ event: "write_limit_unavailable", requestId: tenant.requestId, tool, orgId: tenant.orgId, error: (error as Error).name }));
    return toolError("Stockroom couldn't check the change limit just now, so nothing was changed. Wait a few seconds and try the same call again.");
  }
  if (allowed) return undefined;
  console.warn(JSON.stringify({ event: "write_rate_limited", requestId: tenant.requestId, tool, orgId: tenant.orgId, userId: tenant.userId }));
  return toolError(
    `Rate limit reached: Stockroom allows ${WRITE_LIMIT} changes a minute for one user, and this ${tool} call changed nothing. ` +
      "Wait a minute, then try it again; calls before then will be refused the same way. Tell the user why there is a short wait. Reading tools still work.",
  );
}
