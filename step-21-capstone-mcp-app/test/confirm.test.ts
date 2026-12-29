import { createRequestStateCodec } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { argumentsHash } from "../src/confirm";
import { asRole } from "./admin";
import { addMember, callTool, connect, mcpRaw, signUp, verifyEmail, type User } from "./helpers";

// Step 16, R3: destructive and irreversible tools ask the user first, through a form
// (elicitation) or the two-call fallback, and the confirmation is sealed and bound to
// the company, user, tool, arguments and a 5-minute expiry. Every refusal is tested.

const FORM_CLIENT = { elicitation: { form: {} } };

// `any` on purpose: each test reads only the fields it checks.
async function formCall(token: string, name: string, args: Record<string, unknown>, retry?: { requestState: string; inputResponses: Record<string, unknown> }): Promise<any> {
  const response = await mcpRaw(token, "tools/call", { name, arguments: args, ...(retry ?? {}) }, name, FORM_CLIENT);
  expect(response.status).toBe(200);
  return response.json();
}

const accept = (confirmText: string) => ({ confirm: { action: "accept", content: { confirmText } } });

async function isMember(user: User, orgId: string): Promise<boolean> {
  return (await env.DB.prepare('SELECT 1 AS x FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2').bind(user.userId, orgId).first()) !== null;
}

/** A company with an admin, a second admin and a member to remove. */
async function company(name: string) {
  const admin = await signUp(`${name} Admin`);
  const admin2 = await signUp(`${name} Second Admin`);
  const staff = await signUp(`${name} Staff`);
  await addMember(admin2, admin.personalOrgId, "admin");
  await addMember(staff, admin.personalOrgId, "member");
  await verifyEmail(staff);
  return {
    orgId: admin.personalOrgId,
    admin,
    staff,
    adminToken: await connect(admin),
    admin2Token: await connect(admin2, admin.personalOrgId),
    staffToken: await connect(staff, admin.personalOrgId),
  };
}

describe("R3: confirmation through a form (elicitation)", () => {
  let a: Awaited<ReturnType<typeof company>>;
  beforeAll(async () => {
    a = await company("Form Co");
  });

  it("asks first: input_required with a form that says what will happen, and changes nothing", async () => {
    const reply = await formCall(a.adminToken, "remove_member", { email: a.staff.email });
    expect(reply.result.resultType).toBe("input_required");
    const ask = reply.result.inputRequests.confirm;
    expect(ask.method).toBe("elicitation/create");
    expect(ask.params.mode).toBe("form");
    expect(ask.params.message).toContain(a.staff.email);
    expect(ask.params.message).toContain("lose access");
    // The form asks for one short text, never a password, token or card.
    expect(Object.keys(ask.params.requestedSchema.properties)).toEqual(["confirmText"]);
    expect(typeof reply.result.requestState).toBe("string");
    expect(await isMember(a.staff, a.orgId)).toBe(true);
  });

  it("refuses a wrong confirmation text, and a declined form", async () => {
    const first = await formCall(a.adminToken, "remove_member", { email: a.staff.email });
    const wrong = await formCall(a.adminToken, "remove_member", { email: a.staff.email }, { requestState: first.result.requestState, inputResponses: accept("yes") });
    expect(wrong.result.isError).toBe(true);
    expect(wrong.result.content[0].text).toContain("didn't match");

    const declined = await formCall(a.adminToken, "remove_member", { email: a.staff.email }, { requestState: first.result.requestState, inputResponses: { confirm: { action: "decline" } } });
    expect(declined.result.isError).toBe(true);
    expect(declined.result.content[0].text).toContain("did not confirm");
    expect(await isMember(a.staff, a.orgId)).toBe(true);
  });

  it("refuses a state that was changed by even one character (-32602 before the tool runs)", async () => {
    const first = await formCall(a.adminToken, "remove_member", { email: a.staff.email });
    const state: string = first.result.requestState;
    const flipped = state.slice(0, 20) + (state[20] === "A" ? "B" : "A") + state.slice(21);
    const reply = await formCall(a.adminToken, "remove_member", { email: a.staff.email }, { requestState: flipped, inputResponses: accept(a.staff.email) });
    expect(reply.error.code).toBe(-32602);
    expect(await isMember(a.staff, a.orgId)).toBe(true);
  });

  it("refuses a confirmation reused for other arguments (another person)", async () => {
    const first = await formCall(a.adminToken, "remove_member", { email: a.staff.email });
    const other = "someone-else@example.com";
    const reply = await formCall(a.adminToken, "remove_member", { email: other }, { requestState: first.result.requestState, inputResponses: accept(other) });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("different remove_member call");
  });

  it("refuses a confirmation replayed by another admin of the same company", async () => {
    const first = await formCall(a.adminToken, "remove_member", { email: a.staff.email });
    const reply = await formCall(a.admin2Token, "remove_member", { email: a.staff.email }, { requestState: first.result.requestState, inputResponses: accept(a.staff.email) });
    expect(reply.error.code).toBe(-32602);
    expect(await isMember(a.staff, a.orgId)).toBe(true);
  });

  it("asks a member nothing: an admin-only tool says 403 before any form", async () => {
    const reply = await formCall(a.staffToken, "remove_member", { email: a.staff.email });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("Forbidden (403)");
  });

  it("goes ahead with the right text, typed in any case", async () => {
    const first = await formCall(a.adminToken, "remove_member", { email: a.staff.email });
    const done = await formCall(a.adminToken, "remove_member", { email: a.staff.email }, { requestState: first.result.requestState, inputResponses: accept(` ${a.staff.email.toUpperCase()} `) });
    expect(done.result.isError).toBeFalsy();
    expect(done.result.structuredContent).toEqual({ email: a.staff.email });
    expect(await isMember(a.staff, a.orgId)).toBe(false);
  });
});

describe("R3: the two-call fallback for clients without elicitation", () => {
  let a: Awaited<ReturnType<typeof company>>;
  let b: Awaited<ReturnType<typeof company>>;
  beforeAll(async () => {
    [a, b] = await Promise.all([company("Fallback A"), company("Fallback B")]);
  });

  async function firstToken(token: string, name: string, args: Record<string, unknown>): Promise<string> {
    const reply = await callTool(token, name, args);
    expect(reply.result.isError).toBe(true);
    const text: string = reply.result.content[0].text;
    expect(text).toContain("Confirmation needed, nothing has been changed yet");
    return /confirmationToken "([^"]+)"/.exec(text)![1]!;
  }

  it("the first call changes nothing and returns a sealed token; the second, with it, goes ahead", async () => {
    const sealed = await firstToken(a.adminToken, "update_company_settings", { approvalWaitDays: 5 });
    const before = await callTool(a.adminToken, "get_company_settings", {});
    expect(before.result.structuredContent.approvalWaitDays).not.toBe(5);
    const done = await callTool(a.adminToken, "update_company_settings", { approvalWaitDays: 5, confirmationToken: sealed });
    expect(done.result.isError).toBeFalsy();
    expect(done.result.structuredContent.approvalWaitDays).toBe(5);
  });

  it("refuses the token for changed arguments", async () => {
    const sealed = await firstToken(a.adminToken, "update_company_settings", { approvalWaitDays: 4 });
    const reply = await callTool(a.adminToken, "update_company_settings", { approvalWaitDays: 7, confirmationToken: sealed });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("different update_company_settings call");
  });

  it("refuses the token for another tool", async () => {
    const sealed = await firstToken(a.adminToken, "update_reorder_playbook", { reorderRules: "Full cartons only." });
    const reply = await callTool(a.adminToken, "update_company_settings", { approvalWaitDays: 6, confirmationToken: sealed });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("different update_company_settings call");
  });

  it("refuses a token replayed by an admin of ANOTHER company", async () => {
    const sealed = await firstToken(a.adminToken, "update_company_settings", { approvalWaitDays: 13 });
    const reply = await callTool(b.adminToken, "update_company_settings", { approvalWaitDays: 13, confirmationToken: sealed });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("not valid for you and this call");
    const bSettings = await callTool(b.adminToken, "get_company_settings", {});
    expect(bSettings.result.structuredContent.approvalWaitDays).not.toBe(10);
  });

  it("refuses an expired token", async () => {
    // Sealed with the server's key and binding, but already past its expiry.
    const codec = createRequestStateCodec({
      key: env.REQUEST_STATE_SECRET,
      ttlSeconds: -1,
      bind: () => ["stockroom.confirm", a.orgId, a.admin.userId].join("\0"),
    });
    const args = { approvalWaitDays: 14 };
    const stale = await codec.mint({ tool: "update_company_settings", args: await argumentsHash(args) }, {} as never);
    const reply = await callTool(a.adminToken, "update_company_settings", { ...args, confirmationToken: stale });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("expired");
  });

  it("refuses a token sealed with another key", async () => {
    const codec = createRequestStateCodec({ key: "a-different-key-of-at-least-thirty-two-bytes!!", bind: () => ["stockroom.confirm", a.orgId, a.admin.userId].join("\0") });
    const args = { approvalWaitDays: 15 };
    const forged = await codec.mint({ tool: "update_company_settings", args: await argumentsHash(args) }, {} as never);
    const reply = await callTool(a.adminToken, "update_company_settings", { ...args, confirmationToken: forged });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("not valid");
  });

  it("covers every destructive tool: each one asks before it acts", async () => {
    // The sample data, and an order waiting for approval, so every tool reaches its question.
    await asRole("stockroom_owner", (c) => seedCompany(c, a.orgId));
    const big = await callTool(a.adminToken, "create_purchase_order", { supplier: "Karachi Tea Traders", lines: [{ sku: "TEA-950", quantity: 50 }] });
    const poNumber: string = big.result.structuredContent.poNumber;
    expect((await callTool(a.adminToken, "submit_purchase_order", { poNumber })).result.structuredContent.status).toBe("pending_approval");
    const asks: [string, Record<string, unknown>][] = [
      ["remove_member", { email: a.staff.email }],
      ["update_company_settings", { approvalThreshold: 1000 }],
      ["update_reorder_playbook", { reorderRules: "Full cartons only." }],
      ["import_stock_csv", { kind: "stock_count", csv: "sku,counted\nTEA-950,1\n" }],
      ["cancel_purchase_order", { poNumber: "PO-2", reason: "Not needed" }],
      ["approve_purchase_order", { poNumber }],
      ["reject_purchase_order", { poNumber, reason: "Too much" }],
    ];
    for (const [name, args] of asks) {
      const reply = await callTool(a.adminToken, name, args);
      expect(reply.result.content[0].text, name).toContain("Confirmation needed");
    }
  });
});
