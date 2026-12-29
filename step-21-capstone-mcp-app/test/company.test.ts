import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { asRole, setCompany } from "./admin";
import { addMember, callConfirmed as callTool, connect, mcpRaw, rpc, signUp, verifyEmail, type User } from "./helpers";
// Step 16: destructive tools ask first; callConfirmed answers yes the way a client
// without elicitation does (test/confirm.test.ts tests the asking itself).

// Company settings and the reorder playbook (Neon) and members (D1), called as Claude calls them.

let admin: User;
let member: User;
let adminToken = "";
let memberToken = "";
let orgId = "";

beforeEach(async () => {
  admin = await signUp("Company Admin");
  member = await signUp("Company Member");
  orgId = admin.personalOrgId;
  await addMember(member, orgId, "member");
  adminToken = await connect(admin);
  memberToken = await connect(member, orgId);
});

const ok = async (token: string, tool: string, args: Record<string, unknown> = {}) => {
  const reply = await callTool(token, tool, args);
  expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
  return reply.result.structuredContent;
};
const refused = async (token: string, tool: string, args: Record<string, unknown> = {}): Promise<string> => {
  const reply = await callTool(token, tool, args);
  expect(reply.result.isError, JSON.stringify(reply.result)).toBe(true);
  return reply.result.content[0].text;
};

describe("company settings", () => {
  const DEFAULTS = { approvalThreshold: 50_000, approvalWaitDays: 3, deliveryGraceDays: 2 };

  it("start at the defaults, and a manager's change is seen by everyone in the company at once", async () => {
    expect(await ok(memberToken, "get_company_settings")).toMatchObject(DEFAULTS);
    await ok(adminToken, "update_company_settings", { approvalThreshold: 75_000 });
    expect(await ok(memberToken, "get_company_settings")).toMatchObject({ ...DEFAULTS, approvalThreshold: 75_000 });
  });

  it("keep the fields that weren't given", async () => {
    await ok(adminToken, "update_company_settings", { approvalThreshold: 1_000, approvalWaitDays: 5 });
    expect(await ok(adminToken, "update_company_settings", { deliveryGraceDays: 0 })).toMatchObject({ approvalThreshold: 1_000, approvalWaitDays: 5, deliveryGraceDays: 0 });
  });

  it("can't be changed by staff", async () => {
    expect(await refused(memberToken, "update_company_settings", { approvalThreshold: 1 })).toContain("403");
    expect((await ok(adminToken, "get_company_settings")).approvalThreshold).toBe(DEFAULTS.approvalThreshold);
  });

  it("refuse an empty change and a bad value", async () => {
    expect(await refused(adminToken, "update_company_settings", {})).toContain("No setting was given");
    for (const bad of [{ approvalThreshold: 0 }, { approvalWaitDays: 31 }, { deliveryGraceDays: -1 }, { approvalThreshold: "a lot" }]) {
      const reply = await callTool(adminToken, "update_company_settings", bad);
      expect(reply.error ?? reply.result.isError, JSON.stringify(bad)).toBeTruthy();
    }
  });

  it("are never shown to another company", async () => {
    await ok(adminToken, "update_company_settings", { approvalThreshold: 12_345 });
    const other = await signUp("Other Company");
    expect(await ok(await connect(other), "get_company_settings")).toMatchObject(DEFAULTS);
  });

  it("are held apart by row-level security in the table itself", async () => {
    await ok(adminToken, "update_company_settings", { approvalWaitDays: 7 });
    await asRole(
      "stockroom_app",
      async (c) => {
        await setCompany(c, member.personalOrgId);
        expect((await c.query("SELECT * FROM company_settings WHERE org_id = $1", [orgId])).rowCount).toBe(0);
        expect((await c.query("UPDATE company_settings SET approval_wait_days = 1 WHERE org_id = $1", [orgId])).rowCount).toBe(0);
        await expect(
          c.query("INSERT INTO company_settings (org_id, approval_threshold, approval_wait_days, delivery_grace_days, updated_by) VALUES ($1, 1, 1, 1, 'x')", ["org_someone_else"]),
        ).rejects.toMatchObject({ code: "42501" });
      },
      { keep: false },
    );
  });
});

describe("the reorder playbook", () => {
  it("is empty until a manager writes it; staff can read it but not change it", async () => {
    expect(await ok(memberToken, "get_reorder_playbook")).toEqual({ playbook: null });
    expect(await refused(memberToken, "update_reorder_playbook", { reorderRules: "Full cartons." })).toContain("403");
    await ok(adminToken, "update_reorder_playbook", { reorderRules: "Full cartons only.", reviewSteps: ["Open the dashboard", "Draft one order per supplier"] });
    expect((await ok(memberToken, "get_reorder_playbook")).playbook).toMatchObject({ reorderRules: "Full cartons only.", reviewSteps: ["Open the dashboard", "Draft one order per supplier"] });
    // Only the fields given change.
    expect(await ok(adminToken, "update_reorder_playbook", { approvers: "The owner approves." })).toMatchObject({ reorderRules: "Full cartons only.", approvers: "The owner approves." });
  });
});

describe("list_my_companies", () => {
  it("lists only the user's own companies, marks the current one, and says how to switch", async () => {
    const { companies, howToSwitch } = await ok(memberToken, "list_my_companies");
    expect(companies).toEqual([
      { name: "Company Admin's company", role: "member", current: true },
      { name: "Company Member's company", role: "admin", current: false },
    ]);
    expect(howToSwitch).toMatch(/disconnect.*connect it again.*pick/i);
    expect((await ok(adminToken, "list_my_companies")).companies).toHaveLength(1);
  });

  it("is the only tool about other companies: none switches", async () => {
    const { result } = await rpc(adminToken, "tools/list", {});
    expect(result.tools.filter((t: { name: string }) => /switch|select|set_active/i.test(t.name))).toEqual([]);
  });
});

describe("inviting", () => {
  const invitations = async (user: User) => user.browser.fetch("/api/auth/organization/list-user-invitations");
  const accept = async (user: User, invitationId: string) => user.browser.fetch("/api/auth/organization/accept-invitation", { method: "POST", json: { invitationId } });
  const invitationIdFor = async (email: string) => (await env.DB.prepare('SELECT "id" FROM "invitation" WHERE "email" = ?1').bind(email).first<{ id: string }>())!.id;

  it("brings a person with a verified address into the company, with the invited role", async () => {
    const guest = await signUp("Invited Guest");
    const invited = await ok(adminToken, "invite_member", { email: guest.email.toUpperCase(), role: "member" });
    expect(invited).toMatchObject({ email: guest.email, role: "member", acceptUrl: "http://localhost/invitations" });

    await verifyEmail(guest);
    const open = (await (await invitations(guest)).json()) as { id: string; organizationName: string }[];
    expect(open).toEqual([expect.objectContaining({ organizationName: "Company Admin's company" })]);
    expect((await accept(guest, open[0]!.id)).status).toBe(200);

    const guestToken = await connect(guest, orgId);
    expect((await ok(guestToken, "list_my_companies")).companies).toContainEqual({ name: "Company Admin's company", role: "member", current: true });
    expect(await refused(guestToken, "invite_member", { email: "friend@example.com" })).toContain("403");
  });

  it("can't be accepted with an address that isn't verified", async () => {
    const impostor = await signUp("Impostor");
    await ok(adminToken, "invite_member", { email: impostor.email });
    expect((await invitations(impostor)).status).toBe(403);
    expect((await accept(impostor, await invitationIdFor(impostor.email))).status).toBe(403);
  });

  it("can't be accepted by someone else, or twice", async () => {
    const guest = await signUp("Right Guest");
    const stranger = await signUp("Stranger");
    await verifyEmail(guest);
    await verifyEmail(stranger);
    await ok(adminToken, "invite_member", { email: guest.email });
    const id = await invitationIdFor(guest.email);
    expect((await accept(stranger, id)).status).toBe(403);
    expect((await accept(guest, id)).status).toBe(200);
    expect((await accept(guest, id)).status).toBe(400);
  });

  it("renews an open invitation instead of making a second one", async () => {
    await ok(adminToken, "invite_member", { email: "twice@example.com" });
    await ok(adminToken, "invite_member", { email: "twice@example.com", role: "admin" });
    const { results } = await env.DB.prepare('SELECT "role" FROM "invitation" WHERE "email" = ?1 AND "organizationId" = ?2').bind("twice@example.com", orgId).all();
    expect(results).toEqual([{ role: "admin" }]);
  });

  it("is refused for a member of the company, and to a caller who isn't an admin", async () => {
    expect(await refused(adminToken, "invite_member", { email: member.email })).toContain("already a member");
    expect(await refused(memberToken, "invite_member", { email: "friend@example.com" })).toContain("403");
  });
});

describe("removing", () => {
  it("cuts the person off on their next call, but not from their other company", async () => {
    const ownToken = await connect(member, member.personalOrgId);
    await ok(adminToken, "remove_member", { email: member.email });
    expect((await mcpRaw(memberToken, "tools/list", {})).status).toBe(403);
    expect((await ok(ownToken, "list_my_companies")).companies).toHaveLength(1);
  });

  it("deletes their saved approvals and tokens for this company only", async () => {
    await connect(member, member.personalOrgId);
    const saved = async (model: string, org: string) =>
      (await env.DB.prepare(`SELECT count(*) AS n FROM "${model}" WHERE "userId" = ?1 AND "referenceId" = ?2`).bind(member.userId, org).first<{ n: number }>())!.n;
    expect(await saved("oauthRefreshToken", orgId)).toBeGreaterThan(0);
    await ok(adminToken, "remove_member", { email: member.email });
    for (const model of ["oauthRefreshToken", "oauthConsent"]) {
      expect(await saved(model, orgId), model).toBe(0);
      expect(await saved(model, member.personalOrgId), model).toBeGreaterThan(0);
    }
  });

  it("gives the same answer for a stranger's address and for one with no account", async () => {
    const stranger = await signUp("Someone Elsewhere");
    const known = await refused(adminToken, "remove_member", { email: stranger.email });
    const unknown = await refused(adminToken, "remove_member", { email: "no-account@example.com" });
    expect(known.replace(stranger.email, "?")).toBe(unknown.replace("no-account@example.com", "?"));
    expect((await env.DB.prepare('SELECT count(*) AS n FROM "member" WHERE "userId" = ?1').bind(stranger.userId).first<{ n: number }>())!.n).toBe(1);
  });

  it("is refused for yourself, and to a caller who isn't an admin", async () => {
    expect(await refused(adminToken, "remove_member", { email: admin.email })).toContain("can't remove yourself");
    expect(await refused(memberToken, "remove_member", { email: admin.email })).toContain("403");
  });
});

describe("pages and endpoints", () => {
  it("serves the invitations page with the same protection as the others", async () => {
    const page = await admin.browser.fetch("/invitations");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("doesn't let anyone delete a company from the browser", async () => {
    const reply = await admin.browser.fetch("/api/auth/organization/delete", { method: "POST", json: { organizationId: orgId } });
    expect(reply.ok).toBe(false);
    expect((await ok(adminToken, "list_my_companies")).companies).toHaveLength(1);
  });
});
