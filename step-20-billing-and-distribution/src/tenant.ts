import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import { resolveRoute, UnknownDatabaseError, type Route } from "./router";

// Which company is this call for, and what may the caller do in it? Answered in
// ONE place, once per request, from the VERIFIED access token plus fresh lookups.
// Every tool gets the answer and none works it out again (book lesson 18.10).

export type Role = "admin" | "member";

export interface TenantContext extends Route {
  /** The company (tenant) chosen when the user connected, from the token. */
  orgId: string;
  userId: string;
  /** The user's role in that company right now, read from D1 on this request. */
  role: Role;
  /** Names this one request in the logs, and in any background work it starts. */
  requestId: string;
  /** Step 16: the scopes the verified token was issued with (src/scopes.ts). */
  scopes: string[];
  /** Step 16: the AI app (OAuth client) that made the call, for the audit log. */
  clientId: string;
  // From Route: `tier` and `database`. Only src/router.ts acts on them.
}

/** The claims we read from a verified Better Auth access token. */
export interface VerifiedClaims {
  sub?: string;
  org_id?: unknown;
  azp?: unknown;
  scope?: unknown;
  exp?: number;
}

/** Why a request was turned away, with the HTTP status to answer. */
export interface Refusal {
  status: 403 | 503;
  denied: string;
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
 * Turns verified token claims into the tenant context.
 *
 * The token says WHICH company. Whether the user still belongs to it, and with
 * which role, is read from the membership table on every request. So a removed or
 * demoted user loses access on their next call, not when their token expires.
 */
export async function resolveTenant(claims: VerifiedClaims, db: D1Database): Promise<TenantContext | Refusal> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (!userId || typeof orgId !== "string" || !ID.test(orgId)) {
    return { status: 403, denied: "This token names no company. Disconnect and connect the server again." };
  }
  const role = await currentRole(db, userId, orgId);
  if (!role) return { status: 403, denied: "You are no longer a member of the company this connection is for." };

  const requestId = crypto.randomUUID();
  const scopes = scopesOf(claims);
  const clientId = typeof claims.azp === "string" ? claims.azp.slice(0, 200) : "unknown";
  try {
    return { ...(await resolveRoute(orgId)), orgId, userId, role, requestId, scopes, clientId };
  } catch (error) {
    // Without knowing the company's database we refuse. Guessing the shared one
    // could save a dedicated company's order in the wrong place.
    const code = error instanceof UnknownDatabaseError ? "unknown_database" : (error as { code?: unknown } | null)?.code;
    console.error(JSON.stringify({ event: "tenant_route_error", requestId, orgId, code: typeof code === "string" ? code : "unknown" }));
    return { status: 503, denied: "Your company's data can't be reached just now. Wait a few seconds and try again." };
  }
}

/**
 * The user's role in the company right now, or null if they are no longer in it.
 * Read fresh from the membership table every time: by a request (above), and by
 * background work right before it writes (from step 12), because the user may
 * have been removed or demoted since the work was started.
 */
export async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare('SELECT role FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2')
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

/** The token's scopes, from its space-separated "scope" claim. */
function scopesOf(claims: VerifiedClaims): string[] {
  return typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
}

/**
 * Packs the context into the MCP SDK's per-request auth info.
 *
 * Step 16: `token` is left EMPTY on purpose. The SDK's type wants the raw token
 * here, but nothing in this server needs it after src/index.ts has verified it, and
 * a tool that could read it could also pass it on to another service (token
 * passthrough). The SDK's scope check (requireScopes) reads `scopes`, not the token.
 */
export function toAuthInfo(tenant: TenantContext, claims: VerifiedClaims): AuthInfo {
  return {
    token: "",
    clientId: tenant.clientId,
    scopes: tenant.scopes,
    ...(claims.exp ? { expiresAt: claims.exp } : {}),
    extra: { tenant },
  };
}

/** Reads the context back inside the server factory. */
export function tenantFrom(authInfo: AuthInfo | undefined): TenantContext {
  const tenant = authInfo?.extra?.tenant as TenantContext | undefined;
  // /mcp only reaches the factory after the token check, so this is a bug.
  if (!tenant) throw new Error("No verified tenant on this request");
  return tenant;
}

// ------------------------------------------------- names that carry the company

// Letters, digits, - and _ only. A ":" inside a part could make two different
// names look the same: company "a" with part "b:c", and company "a:b" with "c".
const ID = /^[A-Za-z0-9_-]{1,64}$/;

function safePart(part: string): string {
  if (!ID.test(part)) throw new Error("A tenant-scoped name may hold only letters, digits, - and _");
  return part;
}

/** A Workers KV key that starts with the company, such as org:<orgId>:settings. */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: [string, ...string[]]): string {
  return ["org", ctx.orgId, ...parts].map(safePart).join(":");
}

/** The name of this user's Durable Object in this company (used from step 11). */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return ["org", ctx.orgId, "user", ctx.userId].map(safePart).join(":");
}

/**
 * Step 20: the name of the company's own Durable Object, org:<orgId>, which counts
 * the company's monthly usage. From the verified company only: one object per
 * company, so one company's calls never count against another's.
 */
export function companyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  return ["org", ctx.orgId].map(safePart).join(":");
}

/**
 * Goes with every queue message, Workflow run, task and event (from step 12). It
 * says who the work is for. It does NOT prove they may still do it: no role is in
 * it, so whoever handles the work has to read the current one.
 */
export const tenantEnvelopeSchema = z.strictObject({
  orgId: z.string().regex(ID),
  userId: z.string().regex(ID),
  requestId: z.uuid(),
});
export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
