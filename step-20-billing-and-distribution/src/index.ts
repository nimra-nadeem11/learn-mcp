import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { mcpResourceUrl } from "./auth";
import { getAuth } from "./auth-instance";
import { consentPage, invitationsPage, loginPage, selectCompanyPage } from "./pages";
import { consumeQueue } from "./imports";
import { deadLetterEvents, isEventsDeadLetterQueue, isEventsQueue, deliverCompanyEvents, sweepOutbox } from "./events";
import { createServer } from "./server";
import { handleStripeWebhook } from "./billing";
import { billingAction, billingPage } from "./billing-page";
import { privacyPage, termsPage } from "./legal-pages";
import { ALL_SCOPES, READ_SCOPE } from "./scopes";
import { resolveTenant, tenantFrom, tenantObjectName, toAuthInfo, type VerifiedClaims } from "./tenant";

// The Durable Object class must be exported by the entrypoint so Cloudflare can run
// it (cloudflare.config.ts lists it under exports).
export { UserState } from "./user-state";
// The report Workflow (step 13): exported for the same reason, listed under exports too.
export { GenerateSalesReport } from "./reports";
export { CompanyMeter } from "./company-meter";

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
      // Step 16: a per-user limit on every call (R9). Keyed by company and user from the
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

    // The pages a person sees while connecting (src/pages.ts).
    // Step 20: Stripe tells the server about payments here (signed; src/billing.ts).
    if (pathname === "/stripe/webhook" && request.method === "POST") return handleStripeWebhook(request);
    // Step 20: the billing page outside the chat, and its two buttons (src/billing-page.ts).
    if (pathname === "/billing/checkout" && request.method === "POST") return billingAction(request, "checkout");
    if (pathname === "/billing/portal" && request.method === "POST") return billingAction(request, "portal");

    if (request.method === "GET") {
      if (pathname === "/billing") return billingPage(request);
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
        "learn-mcp-step-20 is running. The MCP endpoint is at /mcp and needs sign-in (OAuth). Events (io.modelcontextprotocol/events): order.created and sales.threshold_reached, by poll or webhook. Tools: describe_schema, answer_business_question, compare_designs, list_orders, get_sales_summary, create_order, add_to_draft, view_draft, clear_draft, submit_draft, get_import_status, generate_sales_report (an MCP task where supported), start_sales_report, get_report_status, confirm_report, cancel_sales_report, list_recent_events, list_my_companies, get_company_settings, search_sales_policy, find_products, show_dashboard, open_order_form, get_my_plan, and for admins upgrade_plan, update_company_settings, update_company_playbook, bulk_import_orders, approve_report, list_company_members, invite_member, remove_member, add_policy_document.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found\n", { status: 404 });
  },

  // The consumer of every queue (cloudflare.config.ts, triggers). Cloudflare calls it
  // with a batch of messages from ONE queue; each message is acked or retried alone.
  async queue(batch): Promise<void> {
    // Step 18: queues are matched by the end of their name, because staging adds
    // "-staging" to every name (cloudflare.config.ts) and the same code runs in both.
    if (isEventsQueue(batch.queue)) {
      // Step 15: event delivery (src/events.ts).
      for (const message of batch.messages) {
        try {
          if (isEventsDeadLetterQueue(batch.queue)) deadLetterEvents(message.body);
          else await deliverCompanyEvents(message.body);
          message.ack();
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          console.error(JSON.stringify({ event: "events_retry", attempts: message.attempts, code: typeof code === "string" ? code : (error as Error).name }));
          message.retry();
        }
      }
      return;
    }
    await consumeQueue(batch);
  },

  // Step 15: the outbox sweeper, every 5 minutes (cloudflare.config.ts). It re-sends
  // events whose queue message was lost, as its own service identity.
  async scheduled(_controller, _env, ctx): Promise<void> {
    ctx.waitUntil(sweepOutbox());
  },
} satisfies ExportedHandler<Env>;
