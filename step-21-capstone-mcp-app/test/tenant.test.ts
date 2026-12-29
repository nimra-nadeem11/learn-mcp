import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantEnvelope, tenantEnvelopeSchema, tenantKey, tenantObjectName, toRole } from "../src/tenant";
import { addMember, callTool, connect, mcpRaw, removeMember, rpc, signUp } from "./helpers";

describe("names that carry the company", () => {
  it("start with the company", () => {
    expect(tenantKey({ orgId: "acme" }, "settings")).toBe("org:acme:settings");
    expect(tenantKey({ orgId: "acme" }, "limits", "daily")).toBe("org:acme:limits:daily");
    expect(tenantObjectName({ orgId: "acme", userId: "u1" })).toBe("org:acme:user:u1");
  });

  it("are never the same for two companies or two users", () => {
    expect(tenantKey({ orgId: "a" }, "settings")).not.toBe(tenantKey({ orgId: "b" }, "settings"));
    expect(tenantObjectName({ orgId: "a", userId: "u" })).not.toBe(tenantObjectName({ orgId: "b", userId: "u" }));
    expect(tenantObjectName({ orgId: "a", userId: "u" })).not.toBe(tenantObjectName({ orgId: "a", userId: "v" }));
  });

  it("refuse a part that could imitate another company's name", () => {
    for (const bad of ["b:settings", "", "a b", "../b", "*"]) {
      expect(() => tenantKey({ orgId: "a" }, bad), bad).toThrow();
      expect(() => tenantKey({ orgId: bad }, "settings"), bad).toThrow();
      expect(() => tenantObjectName({ orgId: "a", userId: bad }), bad).toThrow();
    }
  });
});

describe("TenantEnvelope", () => {
  const ctx = { orgId: "acme", userId: "u1", requestId: crypto.randomUUID() };

  it("carries company, user and request, and no role a handler could trust", () => {
    const full = { ...ctx, role: "admin", tier: "shared", database: "HYPERDRIVE" } as const;
    expect(tenantEnvelope(full)).toEqual(ctx);
  });

  it("is refused when a field is missing, malformed or extra", () => {
    expect(tenantEnvelopeSchema.safeParse(ctx).success).toBe(true);
    for (const bad of [{ ...ctx, orgId: "" }, { ...ctx, orgId: "a:b" }, { orgId: "acme", userId: "u1" }, { ...ctx, role: "admin" }]) {
      expect(tenantEnvelopeSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("roles", () => {
  it.each([["admin", "admin"], ["owner", "admin"], ["member,admin", "admin"], ["member", "member"], ["administrator", "member"], ["", "member"]])("%j counts as %s", (stored, role) => {
    expect(toRole(stored)).toBe(role);
  });
});

describe("the company and role, checked on every request", () => {
  it("refuses a removed member's token on their next call", async () => {
    const admin = await signUp("Tenant Admin");
    const member = await signUp("Tenant Member");
    await addMember(member, admin.personalOrgId, "member");
    const token = await connect(member, admin.personalOrgId);
    expect((await callTool(token, "list_products", {})).result.isError).toBeFalsy();

    await removeMember(member, admin.personalOrgId);
    const response = await mcpRaw(token, "tools/call", { name: "list_products", arguments: {} }, "list_products");
    expect(response.status).toBe(403);
  });

  it("refuses a demoted admin's admin tool on their next call, but keeps the rest working", async () => {
    const owner = await signUp("Tenant Owner");
    const demoted = await signUp("Tenant Demoted");
    await addMember(demoted, owner.personalOrgId, "admin");
    const token = await connect(demoted, owner.personalOrgId);
    expect((await callTool(token, "list_company_members", {})).result.isError).toBeFalsy();

    await env.DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3').bind("member", demoted.userId, owner.personalOrgId).run();
    const refused = await callTool(token, "list_company_members", {});
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("403");
    expect((await callTool(token, "list_products", {})).result.isError).toBeFalsy();
  });
});

describe("no tool takes a company or a user as input", () => {
  // The words of a property's name: orgId, org_id and OrgID all give "org" and "id".
  const FORBIDDEN = /^(org|organi[sz]ation|company|tenant|user|member)_?(id|slug|name)?s?$/i;

  function propertyNames(schema: unknown): string[] {
    if (!schema || typeof schema !== "object") return [];
    const own = Object.keys((schema as { properties?: object }).properties ?? {});
    return [...own, ...Object.values(schema).flatMap(propertyNames)];
  }

  it("in any input schema", async () => {
    const token = await connect(await signUp("Schema Reader"));
    const { result } = await rpc(token, "tools/list", {});
    expect(result.tools.length).toBeGreaterThan(0);
    for (const tool of result.tools as { name: string; inputSchema: unknown }[]) {
      expect(propertyNames(tool.inputSchema).filter((n) => FORBIDDEN.test(n)), tool.name).toEqual([]);
    }
  });

  it("and every tool refuses a call that names another company", async () => {
    const token = await connect(await signUp("Company Namer"));
    const other = await signUp("Company Other");
    const valid: Record<string, Record<string, unknown>> = {
      record_stock_movement: { sku: "TEA-950", kind: "sale", quantity: 1 },
      create_purchase_order: { supplier: "Karachi Tea Traders", lines: [{ sku: "TEA-950", quantity: 1 }] },
      submit_purchase_order: { poNumber: "PO-1" },
      approve_purchase_order: { poNumber: "PO-1" },
      reject_purchase_order: { poNumber: "PO-1" },
      receive_purchase_order: { poNumber: "PO-1" },
      cancel_purchase_order: { poNumber: "PO-1" },
      get_purchase_order: { poNumber: "PO-1" },
      update_company_settings: { approvalThreshold: 10000 },
      update_reorder_playbook: { reorderRules: "Full cartons only." },
      invite_member: { email: "guest@example.com" },
      remove_member: { email: "guest@example.com" },
      import_stock_csv: { kind: "stock_count", csv: "sku,counted\nTEA-950,1\n" },
    };
    const { result } = await rpc(token, "tools/list", {});
    for (const { name } of result.tools as { name: string }[]) {
      const reply = await callTool(token, name, { ...valid[name], org_id: other.personalOrgId });
      expect(reply.error ?? reply.result.isError, name).toBeTruthy();
      expect(JSON.stringify(reply), name).toContain("org_id");
    }
  }, 30_000); // one call per tool: slow when the machine is busy
});
