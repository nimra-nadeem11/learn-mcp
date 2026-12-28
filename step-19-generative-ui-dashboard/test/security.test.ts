import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAuth } from "../src/auth-instance";
import { BASE, callTool, claimsOf, connect, mcpRaw, signUp } from "./helpers";

// Step 16: proof for SECURITY.md. Each describe block names the risk it proves.

/** A token signed with the server's OWN key, with the claims we choose. */
async function signedToken(payload: Record<string, unknown>): Promise<string> {
  const auth = getAuth() as unknown as { api: { signJWT(input: { body: { payload: Record<string, unknown> } }): Promise<{ token: string }> } };
  return (await auth.api.signJWT({ body: { payload } })).token;
}

describe("R4: every token is checked for issuer, audience and expiry", () => {
  it("refuses a call with no token, with a challenge that names our scopes", async () => {
    const response = await mcpRaw(undefined, "tools/list", {});
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain("stockroom:read");
    expect(challenge).toContain("stockroom:write");
  });

  it("accepts a real token, then refuses the same claims for another audience, issuer or time", async () => {
    const user = await signUp("Token Tester");
    const real = await connect(user);
    expect((await mcpRaw(real, "tools/list", {})).status).toBe(200);

    const claims = claimsOf(real);
    const now = Math.floor(Date.now() / 1000);
    // Same signing key, same user, company and scopes: only one claim differs each time.
    const otherAudience = await signedToken({ ...claims, aud: "https://billing.example.com/api" });
    const otherIssuer = await signedToken({ ...claims, iss: "https://evil.example.com" });
    const expired = await signedToken({ ...claims, iat: now - 7200, exp: now - 3600 });
    for (const token of [otherAudience, otherIssuer, expired]) {
      const response = await mcpRaw(token, "tools/list", {});
      expect(response.status).toBe(401);
    }
  });

  it("refuses a token signed with someone else's key", async () => {
    const user = await signUp("Forger");
    const claims = claimsOf(await connect(user));
    const key = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const b64 = (data: string | ArrayBuffer) =>
      btoa(typeof data === "string" ? data : String.fromCharCode(...new Uint8Array(data))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const head = b64(JSON.stringify({ alg: "ES256", typ: "JWT" }));
    const body = b64(JSON.stringify(claims));
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(`${head}.${body}`));
    const response = await mcpRaw(`${head}.${body}.${b64(signature)}`, "tools/list", {});
    expect(response.status).toBe(401);
  });

  it("never hands the raw token to the tools (no passthrough)", async () => {
    // src/tenant.ts leaves authInfo.token empty. The token is only ever read in
    // src/index.ts, where requireMcpAuth verifies it.
    const { toAuthInfo } = await import("../src/tenant");
    const info = toAuthInfo(
      { orgId: "o1", userId: "u1", role: "member", requestId: crypto.randomUUID(), scopes: ["stockroom:read"], clientId: "c1", tier: "shared", database: "HYPERDRIVE" },
      { sub: "u1", org_id: "o1", scope: "stockroom:read" },
    );
    expect(info.token).toBe("");
    expect(info.scopes).toEqual(["stockroom:read"]);
  });
});

describe("R5: scopes per tool", () => {
  it("publishes both scopes in the protected-resource metadata", async () => {
    const response = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`, { headers: { host: "localhost" } });
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { scopes_supported?: string[] };
    expect(metadata.scopes_supported).toEqual(expect.arrayContaining(["stockroom:read", "stockroom:write"]));
  });

  it("lets a read-only token read, and refuses its writes with 403 insufficient_scope", async () => {
    const user = await signUp("Read Only");
    const token = await connect(user, undefined, "openid profile email offline_access stockroom:read");
    expect(claimsOf(token).scope).not.toContain("stockroom:write");

    const read = await callTool(token, "get_company_settings", {});
    expect(read.result.isError).toBeFalsy();

    const write = await mcpRaw(token, "tools/call", { name: "create_order", arguments: { customer: "Anyone", items: [{ product: "Anything", quantity: 1 }] } }, "create_order");
    expect(write.status).toBe(403);
    expect(write.headers.get("www-authenticate") ?? "").toMatch(/insufficient_scope[\s\S]*stockroom:write/);
  });

  it("refuses every call from a token without stockroom:read", async () => {
    const user = await signUp("No Scopes");
    const token = await connect(user, undefined, "openid profile email offline_access");
    const response = await mcpRaw(token, "tools/list", {});
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate") ?? "").toContain("insufficient_scope");
  });

  it("still checks the role for admin tools, whatever the scopes", async () => {
    const admin = await signUp("Owner");
    const member = await signUp("Staff");
    const { addMember } = await import("./helpers");
    await addMember(member, admin.personalOrgId, "member");
    const token = await connect(member, admin.personalOrgId);
    const result = await callTool(token, "list_company_members", {});
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("Forbidden (403)");
  });
});

describe("R12: an audit line for every tool call, with no arguments or secrets", () => {
  it("records who, which tool, when and the outcome, and never the arguments", async () => {
    const user = await signUp("Audited User");
    const token = await connect(user);
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    try {
      await callTool(token, "get_company_settings", {});
      await callTool(token, "update_company_settings", { currency: "USD" }); // asks first
      await callTool(token, "create_order", { customer: "Secret Shop Phone 0300-1234567", items: [{ product: "Nothing", quantity: 1 }] });
    } finally {
      log.mockRestore();
    }
    const audits = lines.filter((l) => l.includes('"event":"audit"')).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(audits.map((a) => [a.tool, a.outcome])).toEqual([
      ["get_company_settings", "ok"],
      ["update_company_settings", "error"], // the fallback's "confirmation needed" answer
      ["create_order", "error"],
    ]);
    for (const a of audits) {
      expect(Object.keys(a).sort()).toEqual(["at", "client", "durationMs", "errorType", "event", "orgId", "outcome", "requestId", "role", "tool", "userId"]);
      expect(a).toMatchObject({ orgId: user.personalOrgId, userId: user.userId, role: "admin" });
    }
    expect(lines.join("\n")).not.toContain("0300-1234567");
  });

  it("marks a form confirmation as asked", async () => {
    const user = await signUp("Audited Form User");
    const token = await connect(user);
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    try {
      await mcpRaw(token, "tools/call", { name: "update_company_settings", arguments: { currency: "USD" } }, "update_company_settings", { elicitation: { form: {} } });
    } finally {
      log.mockRestore();
    }
    expect(lines.some((l) => l.includes('"tool":"update_company_settings"') && l.includes('"outcome":"confirmation_asked"'))).toBe(true);
  });
});

describe("R8: no secret or token in logs, errors or tool results", () => {
  it("keeps the access token and both Worker secrets out of everything it writes or answers", async () => {
    const user = await signUp("Secret Keeper");
    const token = await connect(user);
    const written: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => void written.push(parts.map(String).join(" "))),
    );
    const answers: string[] = [];
    try {
      // A mix of calls that succeed, fail, ask for confirmation, and are refused.
      for (const [name, args] of [
        ["get_company_settings", {}],
        ["list_orders", { limit: 1 }],
        ["create_order", { customer: "Nobody", items: [{ product: "Nothing", quantity: 1 }] }],
        ["update_company_settings", { fiscalYearStartMonth: 3 }],
        ["update_company_settings", { fiscalYearStartMonth: 3, confirmationToken: "v1.tampered.token" }],
        ["remove_member", { email: "nobody@example.com" }],
        ["get_import_status", { importId: crypto.randomUUID() }],
      ] as const) {
        answers.push(JSON.stringify(await callTool(token, name, args)));
      }
      answers.push(await (await mcpRaw(`${token}x`, "tools/list", {})).text());
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const everything = [...written, ...answers].join("\n");
    expect(everything).not.toContain(token);
    expect(everything).not.toContain(env.BETTER_AUTH_SECRET);
    expect(everything).not.toContain(env.REQUEST_STATE_SECRET);
    // The signature part alone, in case a token was cut or reformatted.
    expect(everything).not.toContain(token.split(".")[2]!);
  });
});

describe("R9: per-user rate limits on every call and on searches", () => {
  it("stops a user's 21st search in a minute, and another user is not affected", async () => {
    const busy = await signUp("Busy Searcher");
    const calm = await signUp("Calm Searcher");
    const busyToken = await connect(busy);
    const replies = [];
    for (let i = 0; i < 21; i++) replies.push(await callTool(busyToken, "find_products", { request: "tea" }));
    const limited = replies.filter((r) => /Rate limit reached: Stockroom allows 20 searches/.test(r.result.content[0].text));
    expect(limited).toHaveLength(1);
    const other = await callTool(await connect(calm), "find_products", { request: "tea" });
    expect(other.result.content[0].text).not.toMatch(/Rate limit reached/);
  }, 30_000);

  it("answers 429 with Retry-After once a user passes the call limit, and only for that user", async () => {
    // Deployed the limit is 120 a minute; tests run with a higher one (vitest.config.ts).
    const limit = env.CALL_LIMIT_FOR_TESTS;
    // Cloudflare counts in fixed one-minute windows, so a run that crosses into the
    // next minute starts counting again. If that happens, wait for a fresh minute and
    // run once more, with a new user.
    const minute = () => Math.floor(Date.now() / 60_000);
    async function hammer(name: string): Promise<{ ok: number; refused?: Response; crossed: boolean }> {
      const token = await connect(await signUp(name));
      const start = minute();
      let ok = 0;
      let refused: Response | undefined;
      for (let i = 0; i < limit + 10 && !refused; i++) {
        const response = await mcpRaw(token, "tools/list", {});
        if (response.status === 429) refused = response;
        else {
          expect(response.status).toBe(200);
          ok++;
          await response.body?.cancel();
        }
      }
      return { ok, refused, crossed: minute() !== start };
    }
    let run = await hammer("Runaway Script");
    if (run.crossed) {
      await new Promise((r) => setTimeout(r, 60_000 - (Date.now() % 60_000) + 50));
      run = await hammer("Runaway Script Again");
    }
    const { ok, refused } = run;
    // Cloudflare also lets a few through near the edge: "about the limit", not exact.
    expect(refused, "no 429 after limit + 10 calls").toBeDefined();
    expect(ok).toBeGreaterThanOrEqual(limit);
    expect(ok).toBeLessThanOrEqual(limit + 5);
    expect(refused!.headers.get("retry-after")).toBe("60");
    expect(await refused!.text()).toMatch(/Too many requests.*Nothing was done/);
    // Another user is not affected.
    const other = await mcpRaw(await connect(await signUp("Patient User")), "tools/list", {});
    expect(other.status).toBe(200);
  }, 180_000);
});

describe("R10: malformed and oversized input is refused before anything runs", () => {
  it("refuses bad arguments with a clear error, and saves nothing", async () => {
    const user = await signUp("Fuzzy Input");
    const token = await connect(user);
    const bad: [string, Record<string, unknown>][] = [
      ["create_order", { customer: "x".repeat(10_000), items: [{ product: "Black Tea 950g", quantity: 1 }] }],
      ["create_order", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: -1 }] }],
      ["create_order", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 1.5 }] }],
      ["create_order", { customer: "Rehman Traders", items: Array.from({ length: 21 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) }],
      ["create_order", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: "1; DROP TABLE orders" }] }],
      ["create_order", { customer: "Rehman Traders", items: [{ product: "Black Tea 950g", quantity: 1 }], price: 1 }],
      ["create_order", { customer: "Rehman Traders", date: "yesterday", items: [{ product: "Black Tea 950g", quantity: 1 }] }],
      ["list_orders", { limit: 100_000 }],
      ["search_sales_policy", { question: "q".repeat(5_000) }],
      ["get_import_status", { importId: "../../etc/passwd" }],
      ["get_report_status", { runId: "not-a-uuid" }],
      ["update_company_settings", { currency: "BITCOIN" }],
      ["remove_member", { email: "not an email" }],
      ["bulk_import_orders", { csv: "x".repeat(300_000) }],
    ];
    for (const [name, args] of bad) {
      const reply = await callTool(token, name, args);
      const refused = reply.error ?? reply.result?.isError;
      expect(refused, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBeTruthy();
      // Long input is never echoed back in full.
      expect(JSON.stringify(reply).length, name).toBeLessThan(5_000);
    }
    const orders = await callTool(token, "list_orders", {});
    expect(orders.result.structuredContent.matchingOrders).toBe(0);
  }, 30_000);
});
