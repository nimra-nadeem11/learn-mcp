import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";

// Test helpers that go through the REAL sign-in flow, the way Claude or
// ChatGPT does: register a client, sign up, authorize, consent, swap the code
// for a token, then call /mcp with that token. Nothing is faked or skipped.

export const BASE = "http://localhost";
export const MCP_URL = `${BASE}/mcp`;
const PROTOCOL_VERSION = "2026-07-28";
const REDIRECT_URI = "https://client.example.com/callback";

let ipCounter = 1;
let nextId = 1;

/** A browser: keeps cookies, and has its own IP so rate limits count per user. */
class Browser {
  private cookies = new Map<string, string>();
  readonly ip = `203.0.113.${ipCounter++}`;

  async fetch(path: string, init: { method?: string; json?: unknown; form?: Record<string, string> } = {}): Promise<Response> {
    const headers: Record<string, string> = { host: "localhost", origin: BASE, "cf-connecting-ip": this.ip };
    if (this.cookies.size > 0) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(init.form).toString();
    }
    const response = await exports.default.fetch(`${BASE}${path}`, { method: init.method ?? "GET", headers, body, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return response;
  }
}

/** Only the signed part of a page's query, as the pages in src/pages.ts send it. */
function signedQuery(url: string): string {
  const params = new URL(url, BASE).searchParams;
  const names = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of params) if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
  return signed.toString();
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const toB64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const verifier = toB64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = toB64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

/** Where Better Auth wants the browser to go next (a redirect or a JSON body). */
async function nextUrl(response: Response): Promise<string> {
  const location = response.headers.get("location");
  if (location) return location;
  const data = (await response.json()) as { url?: string; message?: string };
  if (!data.url) throw new Error(`No next URL (HTTP ${response.status}): ${JSON.stringify(data)}`);
  return data.url;
}

export interface User {
  browser: Browser;
  userId: string;
  email: string;
  /** The user's own personal company. */
  personalOrgId: string;
}

let userCounter = 1;

export async function signUp(name: string): Promise<User> {
  const browser = new Browser();
  const email = `user${userCounter++}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const response = await browser.fetch("/api/auth/sign-up/email", { method: "POST", json: { name, email, password: "a-long-test-password" } });
  expect(response.status).toBe(200);
  const { user } = (await response.json()) as { user: { id: string } };
  const membership = await env.DB.prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1').bind(user.id).first<{ organizationId: string }>();
  expect(membership, "the first sign-up creates a personal company").not.toBeNull();
  return { browser, userId: user.id, email, personalOrgId: membership!.organizationId };
}

/** Adds a user to another company, as an admin would (an invitation in a later step). */
export async function addMember(user: User, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

/** Marks an address as verified, as Stockroom's operator does (the server sends no email). */
export async function verifyEmail(user: User): Promise<void> {
  await env.DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?1').bind(user.userId).run();
}

export async function removeMember(user: User, orgId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(user.userId, orgId).run();
}

/**
 * Connects an AI app for this user, like adding the connector in Claude:
 * returns an access token for /mcp. `company` is the company they pick when
 * they belong to more than one.
 */
export const ALL_TEST_SCOPES = "openid profile email offline_access stockroom:read stockroom:write";

export async function connect(user: User, company?: string, scope = ALL_TEST_SCOPES): Promise<string> {
  const { browser } = user;
  const registered = await browser.fetch("/api/auth/oauth2/register", {
    method: "POST",
    json: { client_name: "Test client", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
  });
  expect(registered.status).toBe(201); // 201 Created: a new client record
  const { client_id } = (await registered.json()) as { client_id: string };

  const { verifier, challenge } = await pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: MCP_URL,
  });
  let url = await nextUrl(await browser.fetch(`/api/auth/oauth2/authorize?${query}`));

  if (url.startsWith("/select-company")) {
    if (!company) throw new Error("This user is in several companies: pass the one to pick");
    const chose = await browser.fetch("/api/auth/organization/set-active", { method: "POST", json: { organizationId: company } });
    expect(chose.status).toBe(200);
    url = await nextUrl(await browser.fetch("/api/auth/oauth2/continue", { method: "POST", json: { postLogin: true, oauth_query: signedQuery(url) } }));
  }
  if (url.startsWith("/consent")) {
    url = await nextUrl(await browser.fetch("/api/auth/oauth2/consent", { method: "POST", json: { accept: true, oauth_query: signedQuery(url) } }));
  }

  const code = new URL(url).searchParams.get("code");
  expect(code, `expected a code in ${url}`).toBeTruthy();
  const tokens = await browser.fetch("/api/auth/oauth2/token", {
    method: "POST",
    form: { grant_type: "authorization_code", code: code!, redirect_uri: REDIRECT_URI, client_id, code_verifier: verifier, resource: MCP_URL },
  });
  expect(tokens.status).toBe(200);
  return ((await tokens.json()) as { access_token: string }).access_token;
}

/** Decodes a JWT's payload (no checking: the tests only read claims). */
export function claimsOf(token: string): Record<string, unknown> {
  const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)) as Record<string, unknown>;
}

/** Sends one stateless MCP request to /mcp, as a 2026-07-28 client does. */
export async function mcpRaw(
  token: string | undefined,
  method: string,
  params: Record<string, unknown>,
  mcpName?: string,
  clientCapabilities: Record<string, unknown> = {},
): Promise<Response> {
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      // A direct call to the Worker sends no Host, and the handler refuses
      // requests without an allowed Host (DNS-rebinding protection).
      host: "localhost",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(mcpName ? { "mcp-name": mcpName } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    }),
  });
}

/** An MCP request that must succeed at the HTTP level; returns the JSON-RPC reply. */
// `any` on purpose: each test reads only the few fields it checks.
export async function rpc(token: string, method: string, params: Record<string, unknown>, mcpName?: string): Promise<any> {
  const response = await mcpRaw(token, method, params, mcpName);
  expect(response.status).toBe(200);
  return response.json();
}

// `any` on purpose, as above.
export async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<any> {
  return rpc(token, "tools/call", { name, arguments: args }, name);
}

/**
 * Step 16: calls a destructive tool the way a client WITHOUT elicitation does after
 * the user said yes: the first call returns a confirmationToken and changes nothing,
 * the second sends it back. Returns the second reply.
 */
// `any` on purpose, as above.
export async function callConfirmed(token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const first = await callTool(token, name, args);
  const text: string = first.result?.content?.[0]?.text ?? "";
  const sealed = /confirmationToken "([^"]+)"/.exec(text)?.[1];
  // No token: the call was refused (role, rate limit, bad input) or needed no confirmation.
  if (!sealed) return first;
  return callTool(token, name, { ...args, confirmationToken: sealed });
}
