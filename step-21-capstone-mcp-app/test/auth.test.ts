import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { addMember, BASE, callTool, claimsOf, connect, MCP_URL, mcpRaw, removeMember, signUp } from "./helpers";

describe("sign-in at /mcp", () => {
  it("answers 401 without a token and says where to sign in", async () => {
    const response = await mcpRaw(undefined, "tools/list", {});
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("publishes protected-resource metadata that points to our auth server", async () => {
    const response = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`, { headers: { host: "localhost" } });
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe(MCP_URL);
    expect(metadata.authorization_servers).toEqual([`${BASE}/api/auth`]);
  });

  it("advertises Client ID Metadata Documents and keeps registration as a fallback", async () => {
    const response = await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`, { headers: { host: "localhost" } });
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
  });

  it("refuses a token whose signature was tampered with", async () => {
    const token = await connect(await signUp("Tamper Tester"));
    const [header, , signature] = token.split(".");
    const forged = { ...claimsOf(token), org_id: "someone-elses-company" };
    const payload = btoa(JSON.stringify(forged)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const response = await mcpRaw(`${header}.${payload}.${signature}`, "tools/list", {});
    expect(response.status).toBe(401);
  });

  it("issues a token for this /mcp only, with the user's company in it", async () => {
    const user = await signUp("Claims Tester");
    const claims = claimsOf(await connect(user));
    expect(claims.sub).toBe(user.userId);
    expect(claims.org_id).toBe(user.personalOrgId);
    expect(claims.aud).toContain(MCP_URL);
  });
});

describe("roles", () => {
  it("lets an admin list the company's members", async () => {
    const admin = await signUp("Admin Amna");
    const member = await signUp("Member Danish");
    await addMember(member, admin.personalOrgId, "member");

    const reply = await callTool(await connect(admin), "list_company_members", {});
    expect(reply.result.isError).toBeFalsy();
    const members = reply.result.structuredContent.members as { name: string; role: string }[];
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Admin Amna", role: "admin" }),
        expect.objectContaining({ name: "Member Danish", role: "member" }),
      ]),
    );
  });

  it("refuses the admin-only tool to a member with a clear 403-style error", async () => {
    const admin = await signUp("Admin Sana");
    const member = await signUp("Member Omar");
    await addMember(member, admin.personalOrgId, "member");

    const reply = await callTool(await connect(member, admin.personalOrgId), "list_company_members", {});
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("403");
    expect(reply.result.content[0].text).toContain("only managers");
  });

  it("cuts off a removed member on their next call, even with a valid token", async () => {
    const admin = await signUp("Admin Hina");
    const member = await signUp("Member Zain");
    await addMember(member, admin.personalOrgId, "member");
    const token = await connect(member, admin.personalOrgId);
    expect((await mcpRaw(token, "tools/list", {})).status).toBe(200);

    await removeMember(member, admin.personalOrgId);
    const response = await mcpRaw(token, "tools/list", {});
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain("no longer a member");
  });
});
