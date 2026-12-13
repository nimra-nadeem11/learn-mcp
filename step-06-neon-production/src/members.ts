import { env } from "cloudflare:workers";
import { z } from "zod";
import { toRole } from "./identity";

// The people in one company, read from the D1 sign-in database. The company
// ID always comes from the caller's verified identity, never from tool input.

export const MEMBERS_MAX = 100;

export const memberSchema = z.object({
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: z.enum(["admin", "member"]).describe("What the member may do in the company."),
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
