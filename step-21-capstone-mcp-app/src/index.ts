import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { mcpResourceUrl } from "./auth";
import { getAuth } from "./auth-instance";
import { consentPage, invitationsPage, loginPage, selectCompanyPage } from "./pages";
import { consumeQueue } from "./imports";
import { createServer } from "./server";
import { privacyPage, termsPage } from "./legal-pages";
import { ALL_SCOPES, READ_SCOPE } from "./scopes";
import { resolveTenant, tenantFrom, tenantObjectName, toAuthInfo, type VerifiedClaims } from "./tenant";

// The purchase order approval Workflow must be exported by the entrypoint so
// Cloudflare can run it (cloudflare.config.ts lists it under exports).
export { PurchaseOrderApproval } from "./po-workflow";

// Created once. The factory builds a fresh McpServer for every request and gets
// the verified tenant context through the SDK's per-request
// `authInfo`, which only the protected route below ever sets.
const mcpHandler = createMcpHandler((ctx) => createServer(tenantFrom(ctx.authInfo)), { route: "/mcp" });

/** A JSON-RPC error with an HTTP status, for callers we turn away at /mcp. */
function mcpError(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });
}

// /mcp needs a valid access token. requireMcpAuth checks its signature against
// Better Auth's keys, its issuer, its expiry and its audience (it must have
// been issued for THIS server's /mcp, so a token for another server is
// refused). With no token, or a bad one, it answers 401 with a
// WWW-Authenticate header pointing at our protected-resource metadata: that is
// how Claude and ChatGPT find out where to sign the user in.
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function getProtectedMcp(): (request: Request) => Promise<Response> {
  protectedMcp ??= requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      // Company, user, role and database, worked out once for the whole request.
      const tenant = await resolveTenant(claims as VerifiedClaims, env.DB);
      if ("denied" in tenant) return mcpError(tenant.status, tenant.denied);
      // A per-user limit on every call (R9). Keyed by company and user from the
      // verified token, so one person can't use up another's allowance.
      const { success } = await env.CALL_LIMIT.limit({ key: tenantObjectName(tenant) });
      if (!success) {
        console.warn(JSON.stringify({ event: "call_rate_limited", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId }));
        const limited = mcpError(429, "Too many requests: Stockroom allows 120 calls a minute for one user. Nothing was done. Wait a minute, then try again.");
        limited.headers.set("retry-after", "60");
        return limited;
      }
      // Step 16: the raw token is NOT handed on. Tools get the verified claims they
      // need (company, user, client, scopes, expiry) and never the token itself, so no
      // tool can pass it to another service (token passthrough, book lesson 18.6).
      return mcpHandler.fetch(request, { authInfo: toAuthInfo(tenant, claims as VerifiedClaims) });
    },
    {
      resource: mcpResourceUrl(env.BETTER_AUTH_URL),
      // Step 16: every /mcp call needs stockroom:read; a token without it gets 403
      // insufficient_scope. Writes need stockroom:write as well, per tool (src/scopes.ts).
      requiredScopes: [READ_SCOPE],
      // What the 401 challenge tells a client to ask for at sign-in: both scopes, plus
      // offline_access so it gets a refresh token and openid/profile/email for sign-in.
      challengeScopes: [...ALL_SCOPES],
    },
  );
  return protectedMcp;
}

// Browser-based MCP clients (such as the MCP Inspector) read these from another
// origin, so they need CORS. They are public documents or token endpoints that
// use no cookies, so allowing any origin exposes nothing private.
const PUBLIC_CORS_PATHS = ["/.well-known/", "/api/auth/oauth2/token", "/api/auth/oauth2/register", "/api/auth/jwks"];

function withPublicCors(response: Response): Response {
  const cors = new Response(response.body, response);
  cors.headers.set("access-control-allow-origin", "*");
  cors.headers.set("access-control-expose-headers", "WWW-Authenticate, Mcp-Session-Id");
  return cors;
}

function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-method, mcp-name, accept, dpop",
      "access-control-max-age": "86400",
    },
  });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      // The CORS preflight carries no token, so it goes straight to the handler.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      return withPublicCors(await getProtectedMcp()(request));
    }

    // Better Auth: sign-in, OAuth endpoints and the discovery documents.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      const isPublic = PUBLIC_CORS_PATHS.some((p) => pathname.startsWith(p));
      if (isPublic && request.method === "OPTIONS") return preflight();
      const response = await getAuth().handler(request);
      return isPublic ? withPublicCors(response) : response;
    }

    // The pages a person sees while connecting (src/pages.ts), and the legal pages.
    if (request.method === "GET") {
      if (pathname === "/privacy") return privacyPage();
      if (pathname === "/terms") return termsPage();
      if (pathname === "/login") return loginPage();
      if (pathname === "/consent") return consentPage();
      if (pathname === "/select-company") return selectCompanyPage();
      if (pathname === "/invitations") return invitationsPage();
    }

    // A friendly hint for anyone who opens the Worker's URL in a browser.
    if (pathname === "/") {
      return new Response(
        "Stockroom Inventory (learn-mcp-step-21) is running. The MCP endpoint is at /mcp and needs sign-in (OAuth). Tools: list_products, list_suppliers, record_stock_movement, open_reorder_form, show_inventory_dashboard, create_purchase_order, submit_purchase_order, receive_purchase_order, list_purchase_orders, get_purchase_order, get_import_status, list_my_companies, get_company_settings, get_reorder_playbook, and for managers approve_purchase_order, reject_purchase_order, cancel_purchase_order, import_stock_csv, update_company_settings, update_reorder_playbook, list_company_members, invite_member, remove_member. Skills: weekly-reorder-review and the company's own company-reorder-playbook.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found\n", { status: 404 });
  },

  // The consumer of the stock-imports queue and its dead-letter queue
  // (cloudflare.config.ts, triggers). Each message is acked or retried alone.
  async queue(batch): Promise<void> {
    await consumeQueue(batch);
  },
} satisfies ExportedHandler<Env>;
