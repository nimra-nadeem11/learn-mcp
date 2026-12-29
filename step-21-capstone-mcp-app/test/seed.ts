import { expect } from "vitest";
import { seedCompany, type Profile } from "../scripts/seed-my-company.ts";
import { asRole, setCompany } from "./admin";
import { callConfirmed, callTool, connect, signUp, type User } from "./helpers";

// Shared by the Stockroom Inventory tests: a signed-up manager whose personal company
// holds one of the sample data sets (scripts/seed-my-company.ts), and short ways to
// call a tool and read its answer or its error.

export interface Seeded {
  user: User;
  token: string;
  orgId: string;
}

/** A new user, manager (owner) of their personal company, seeded with `profile`, connected. */
export async function seededManager(name: string, profile: Profile = "distributor"): Promise<Seeded> {
  const user = await signUp(name);
  await asRole("stockroom_owner", (client) => seedCompany(client, user.personalOrgId, profile));
  return { user, token: await connect(user), orgId: user.personalOrgId };
}

/** The tool's structuredContent; fails the test on an error. */
export async function ok(token: string, tool: string, args: Record<string, unknown> = {}, confirmed = false) {
  const reply = await (confirmed ? callConfirmed : callTool)(token, tool, args);
  expect(reply.result?.isError, JSON.stringify(reply.result?.content ?? reply.error)).toBeFalsy();
  return reply.result.structuredContent;
}

/** The tool's error text; fails the test if it worked. */
export async function fails(token: string, tool: string, args: Record<string, unknown> = {}, confirmed = false): Promise<string> {
  const reply = await (confirmed ? callConfirmed : callTool)(token, tool, args);
  expect(reply.result?.isError ?? Boolean(reply.error), JSON.stringify(reply)).toBe(true);
  return reply.result?.content?.[0]?.text ?? reply.error?.message ?? "";
}

/** A product's quantity on hand, read as the owner with the company set (RLS on). */
export async function onHand(orgId: string, sku: string): Promise<number> {
  return asRole("stockroom_owner", async (c) => {
    await setCompany(c, orgId);
    const { rows } = await c.query<{ n: number }>(
      "SELECT COALESCE(sum(m.qty_change), 0)::int AS n FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id WHERE p.org_id = $1 AND p.sku = $2",
      [orgId, sku],
    );
    return rows[0]!.n;
  });
}
