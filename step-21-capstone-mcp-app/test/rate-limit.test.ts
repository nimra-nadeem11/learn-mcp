import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { overWriteLimit } from "../src/rate-limit";
import type { TenantContext } from "../src/tenant";
import { callConfirmed, callTool, signUp } from "./helpers";
import { seededManager } from "./seed";

// The write rate limit: Cloudflare's rate-limit binding, keyed by
// org:<orgId>:user:<userId>. Production allows 30 changes a minute
// (cloudflare.config.ts); the tests' binding allows WRITE_LIMIT_FOR_TESTS, so the
// rest of the suite never hits it. Each test uses its own user.

const tenantFor = (orgId: string, userId: string): TenantContext => ({
  orgId, userId, role: "admin", requestId: crypto.randomUUID(), scopes: [], clientId: "test", tier: "shared", database: "HYPERDRIVE",
});

/** Uses up the user's allowance, as a runaway script would. */
async function exhaust(tenant: TenantContext) {
  for (let i = 0; i < env.WRITE_LIMIT_FOR_TESTS; i++) await overWriteLimit(tenant, "record_stock_movement");
}

describe("the write rate limit", () => {
  it("lets the allowance through, then refuses, per user per company", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = tenantFor("orgLimitA", "sameUser");
    const results = await Promise.all(Array.from({ length: env.WRITE_LIMIT_FOR_TESTS + 5 }, () => overWriteLimit(a, "record_stock_movement")));
    expect(results.filter((r) => r === undefined)).toHaveLength(env.WRITE_LIMIT_FOR_TESTS);
    // The same user in another company, and another user in the same one, are counted on their own.
    expect(await overWriteLimit(tenantFor("orgLimitB", "sameUser"), "record_stock_movement")).toBeUndefined();
    expect(await overWriteLimit(tenantFor("orgLimitA", "otherUser"), "record_stock_movement")).toBeUndefined();
  });

  it("stops every write tool with an error that says what to do, and keeps reads working", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = await seededManager("Busy Script");
    await exhaust(tenantFor(m.orgId, m.user.userId));

    const move = await callTool(m.token, "record_stock_movement", { sku: "TEA-950", kind: "sale", quantity: 1 });
    const text = move.result.content[0].text as string;
    expect(text).toMatch(/Rate limit reached: Stockroom allows 30 changes a minute/);
    expect(text).toMatch(/this record_stock_movement call changed nothing/);
    expect((await callTool(m.token, "create_purchase_order", { supplier: "Karachi Tea Traders", lines: [{ sku: "TEA-950", quantity: 1 }] })).result.content[0].text).toMatch(/Rate limit reached.*create_purchase_order/);
    // A confirmed tool asks first (asking isn't counted), then the confirmed call is limited.
    expect((await callConfirmed(m.token, "update_company_settings", { approvalWaitDays: 4 })).result.content[0].text).toMatch(/Rate limit reached.*update_company_settings/);
    // ...while tools that only read are not limited.
    expect((await callTool(m.token, "list_products", {})).result.isError).toBeFalsy();
    // Nothing was changed: TEA-950 is still at the seed's 12.
    expect((await callTool(m.token, "list_products", { search: "TEA-950" })).result.structuredContent.products[0].onHand).toBe(12);
  }, 30_000);

  it("fails closed when the limit can't be checked", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.WRITE_LIMIT, "limit").mockRejectedValueOnce(new Error("binding down"));
    const user = await signUp("Unchecked Writer");
    const result = await overWriteLimit(tenantFor(user.personalOrgId, user.userId), "record_stock_movement");
    expect(result?.content[0]?.text).toContain("couldn't check the change limit");
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({ event: "write_limit_unavailable", tool: "record_stock_movement" });
    vi.restoreAllMocks();
  });
});
