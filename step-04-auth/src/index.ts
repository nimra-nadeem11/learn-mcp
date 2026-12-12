import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { createAuth, mcpResourceUrl, type Auth } from "./auth";
import { identityFrom, resolveIdentity, toAuthInfo, type VerifiedClaims } from "./identity";
import { consentPage, loginPage, selectCompanyPage } from "./pages";
import { createServer } from "./server";

// Built ONCE per Worker copy, on its first request (not at startup: Better Auth
// reads D1 when it starts, and a Worker may not do I/O outside a request).
// It holds no request or user data; Better Auth keeps everything in D1.
let authInstance: Auth | undefined;
function getAuth(): Auth {
  authInstance ??= createAuth({ database: env.DB, baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET });
  return authInstance;
}

// Created once. The factory builds a fresh McpServer for every request and gets
// the verified identity through the SDK's per-request
// `authInfo`, which only the protected route below ever sets.
const mcpHandler = createMcpHandler(
  (ctx) => createServer(identityFrom(ctx.authInfo), () => mcpHandler.notify.resourcesChanged()),
  { route: "/mcp" },
);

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
      // The company comes from the verified token; the role from D1, right now.
      const identity = await resolveIdentity(claims as VerifiedClaims, env.DB);
      if ("denied" in identity) return mcpError(403, identity.denied);
      const token = request.headers.get("authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return mcpHandler.fetch(request, { authInfo: toAuthInfo(identity, claims as VerifiedClaims, token) });
    },
    { resource: mcpResourceUrl(env.BETTER_AUTH_URL) },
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
    if (request.method === "GET") {
      if (pathname === "/login") return loginPage();
      if (pathname === "/consent") return consentPage();
      if (pathname === "/select-company") return selectCompanyPage();
    }

    // A friendly hint for anyone who opens the Worker's URL in a browser.
    if (pathname === "/") {
      return new Response(
        "learn-mcp-step-04 is running. The MCP endpoint is at /mcp and needs sign-in (OAuth). Tools: list_notes, get_note, create_note, delete_note, list_company_members (admins). Resources: note://{id}. Prompt: summarize_notes.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
