import { ProtocolError, ProtocolErrorCode, requireScopes } from "@modelcontextprotocol/server";

// Step 16: what a token may do, by scope (book lesson 18.7). Two scopes, one per
// kind of tool:
//   stockroom:read   every /mcp call needs it (checked once, in src/index.ts)
//   stockroom:write  every tool that changes something needs it too (per tool, below)
//
// A scope says what the TOKEN was issued for. It never says what the PERSON may do:
// whether they are an admin or a member is read from D1 on every request
// (src/tenant.ts), and admin tools check that role themselves. Both must allow a call.

export const READ_SCOPE = "stockroom:read";
export const WRITE_SCOPE = "stockroom:write";

/** Every scope the authorization server knows: OpenID's four, then ours. */
export const ALL_SCOPES = ["openid", "profile", "email", "offline_access", READ_SCOPE, WRITE_SCOPE] as const;

/**
 * Put on every tool that writes, as its `scopeChallenge`. The MCP SDK runs it before
 * the tool: a token without stockroom:write gets HTTP 403 with an
 * `insufficient_scope` challenge naming the scope, so the client can ask the user to
 * grant it (step-up). It checks the token's scopes only; the role check stays ours.
 */
export const NEEDS_WRITE = requireScopes(WRITE_SCOPE);

/** For handlers the SDK doesn't route through a tool (tasks/*, events/*). */
export function hasScope(scopes: readonly string[], scope: string): boolean {
  return scopes.includes(scope);
}

/**
 * The same rule for a method that isn't a tool call. tasks/update, tasks/cancel and
 * events/subscribe|unsubscribe change something, so they need stockroom:write; the
 * SDK's scopeChallenge only covers tools, so these handlers call this first.
 */
export function requireWrite(tenant: { scopes: readonly string[] }): void {
  if (hasScope(tenant.scopes, WRITE_SCOPE)) return;
  throw new ProtocolError(
    ProtocolErrorCode.InvalidRequest,
    `Forbidden (403): this connection's token was not issued with the ${WRITE_SCOPE} scope, so it can only read. Nothing was changed. Reconnect Stockroom and allow changes.`,
    { requiredScopes: [WRITE_SCOPE] },
  );
}
