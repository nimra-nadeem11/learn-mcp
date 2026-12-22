import { env } from "cloudflare:workers";
import { z } from "zod";
import { getAuth } from "./auth-instance";
import { toRole, type TenantContext } from "./tenant";
import { RecoverableError } from "./tool-errors";

// The people in one company, in the D1 sign-in database. The company always comes
// from the caller's tenant context, never from tool input.
//
// Better Auth's own endpoints for these changes expect a signed-in BROWSER. A tool
// call has an access token instead, so the writes go through Better Auth's database
// adapter. The adapter checks no rights: src/company-tools.ts checks the admin role
// before calling anything here that changes something.

export const MEMBERS_MAX = 100;
const INVITATIONS_MAX = 50;
const INVITATION_DAYS = 7;

const roleSchema = z.enum(["admin", "member"]);

export const memberSchema = z.object({
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: roleSchema.describe("What the member may do in the company."),
  joinedAt: z.string().describe("When they joined the company, ISO 8601 in UTC."),
});
export type Member = z.infer<typeof memberSchema>;

export async function listCompanyMembers(orgId: string): Promise<Member[]> {
  const { results } = await env.DB.prepare(
    `SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ?1
      ORDER BY m."createdAt"
      LIMIT ?2`,
  )
    .bind(orgId, MEMBERS_MAX)
    .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
  return results.map((r) => ({
    name: r.name,
    email: r.email,
    role: toRole(r.role),
    joinedAt: new Date(r.joinedAt).toISOString(),
  }));
}

export const myCompanySchema = z.object({
  name: z.string(),
  role: roleSchema.describe("The user's role in that company."),
  current: z.boolean().describe("True for the one company this connection works in."),
});

/** The caller's own companies. No IDs: the model has no use for one, and no tool takes one. */
export async function listMyCompanies(ctx: TenantContext): Promise<z.infer<typeof myCompanySchema>[]> {
  const { results } = await env.DB.prepare(
    `SELECT o."id" AS id, o."name" AS name, m."role" AS role
       FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
      WHERE m."userId" = ?1
      ORDER BY o."name"
      LIMIT ?2`,
  )
    .bind(ctx.userId, MEMBERS_MAX)
    .all<{ id: string; name: string; role: string }>();
  return results.map((r) => ({ name: r.name, role: toRole(r.role), current: r.id === ctx.orgId }));
}

export interface Invited {
  email: string;
  role: "admin" | "member";
  expiresAt: string;
  acceptUrl: string;
}

/** The member of the caller's company with this address, if there is one. */
async function findMember(ctx: TenantContext, address: string): Promise<{ id: string } | null> {
  return env.DB.prepare('SELECT u."id" AS id FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?1 AND lower(u."email") = ?2')
    .bind(ctx.orgId, address)
    .first<{ id: string }>();
}

/** Saves an invitation. Inviting the same address again renews it, with the new role. */
export async function inviteMember(ctx: TenantContext, email: string, role: "admin" | "member"): Promise<Invited> {
  const address = email.toLowerCase();
  if (await findMember(ctx, address)) throw new RecoverableError(`${address} is already a member of your company, so no invitation was made.`);

  const { adapter } = await getAuth().$context;
  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const company = { field: "organizationId", value: ctx.orgId };
  const pending = { field: "status", value: "pending" };
  const existing = await adapter.findOne<{ id: string }>({ model: "invitation", where: [company, pending, { field: "email", value: address }] });
  if (existing) {
    await adapter.update({ model: "invitation", where: [{ field: "id", value: existing.id }, company], update: { role, expiresAt, inviterId: ctx.userId } });
  } else {
    if ((await adapter.count({ model: "invitation", where: [company, pending] })) >= INVITATIONS_MAX) {
      throw new RecoverableError(`Your company already has ${INVITATIONS_MAX} open invitations, so no new one was made.`);
    }
    await adapter.create({
      model: "invitation",
      data: { organizationId: ctx.orgId, email: address, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: ctx.userId },
    });
  }
  return { email: address, role, expiresAt: expiresAt.toISOString(), acceptUrl: `${env.BETTER_AUTH_URL}/invitations` };
}

/**
 * Takes a person out of the caller's company. Their next call is refused, because
 * src/tenant.ts looks for the membership on every request.
 */
export async function removeMember(ctx: TenantContext, email: string): Promise<{ email: string }> {
  const address = email.toLowerCase();
  const person = await findMember(ctx, address);
  // The same answer whether or not the address has an account somewhere else.
  if (!person) throw new RecoverableError(`${address} isn't a member of your company, so nobody was removed. Use list_company_members to see who is.`);
  // The caller is an admin, so a company always keeps at least one.
  if (person.id === ctx.userId) throw new RecoverableError("You can't remove yourself, so nothing was changed. Another admin of your company has to do it.");

  const { adapter } = await getAuth().$context;
  const company = { field: "organizationId", value: ctx.orgId };
  // An open invitation would let them straight back in, so it goes first.
  await adapter.deleteMany({ model: "invitation", where: [company, { field: "email", value: address }] });
  await adapter.deleteMany({ model: "member", where: [company, { field: "userId", value: person.id }] });

  // The membership is what cuts them off. Their saved approvals and tokens for THIS
  // company are of no more use, so tidy them up. Other companies' stay.
  const connection = [{ field: "userId", value: person.id }, { field: "referenceId", value: ctx.orgId }];
  for (const model of ["oauthAccessToken", "oauthRefreshToken", "oauthConsent"]) await adapter.deleteMany({ model, where: connection });
  return { email: address };
}
