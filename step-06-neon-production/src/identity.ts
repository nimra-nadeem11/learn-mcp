import type { AuthInfo } from "@modelcontextprotocol/server";

// Who is calling, as the tools see it. Built once per request in src/index.ts
// from the VERIFIED access token plus a fresh membership lookup in D1.

export type Role = "admin" | "member";

export interface Identity {
  userId: string;
  /** The company (tenant) chosen when the user connected, from the token. */
  orgId: string;
  /** The user's role in that company right now, read from D1 on this request. */
  role: Role;
}

/** The claims we read from a verified Better Auth access token. */
export interface VerifiedClaims {
  sub?: string;
  org_id?: unknown;
  azp?: unknown;
  scope?: unknown;
  exp?: number;
}

/**
 * Better Auth can store several roles in one field ("admin,member"), and the
 * organization plugin calls a company's creator "owner" by default. Anything
 * that includes admin or owner counts as admin; anything else is a member.
 */
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/**
 * Turns verified token claims into an Identity, re-checking membership in D1
 * on every request so a removed or demoted user loses access on their next
 * call, not when their token expires. Returns a reason string when the caller
 * has no access.
 */
export async function resolveIdentity(claims: VerifiedClaims, db: D1Database): Promise<Identity | { denied: string }> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (!userId || typeof orgId !== "string" || orgId === "") {
    return { denied: "This token names no company. Disconnect and connect the server again." };
  }
  const row = await db
    .prepare('SELECT role FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2')
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) {
    return { denied: "You are no longer a member of the company this connection is for." };
  }
  return { userId, orgId, role: toRole(row.role) };
}

/** Packs the identity into the MCP SDK's per-request auth info. */
export function toAuthInfo(identity: Identity, claims: VerifiedClaims, token: string): AuthInfo {
  return {
    token,
    clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    ...(claims.exp ? { expiresAt: claims.exp } : {}),
    extra: { identity },
  };
}

/** Reads the identity back inside the server factory. */
export function identityFrom(authInfo: AuthInfo | undefined): Identity {
  const identity = authInfo?.extra?.identity as Identity | undefined;
  // /mcp only reaches the factory after the token check, so this is a bug.
  if (!identity) throw new Error("No verified identity on this request");
  return identity;
}
