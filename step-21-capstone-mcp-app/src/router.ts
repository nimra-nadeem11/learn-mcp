import { env } from "cloudflare:workers";
import { inCompanyTransaction, type Tx } from "./db";
import { withSpan } from "./tracing";

// The tenant router: the ONLY file that opens a company's database. Stockroom
// Inventory keeps every company in one shared Neon database, kept apart by forced
// row-level security (NOTES.md: no customer needs a dedicated database yet, so the
// enterprise tier is left out). Tools call forTenant() and never see a binding, so a
// dedicated database can be added here later without changing a single tool.

export type Tier = "shared";

// Every database this Worker can reach, by the name of its Hyperdrive binding.
const DATABASES = {
  HYPERDRIVE: () => env.HYPERDRIVE,
};
export type DatabaseName = keyof typeof DATABASES;
const SHARED: DatabaseName = "HYPERDRIVE";

export interface Route {
  tier: Tier;
  database: DatabaseName;
}

/** Which database holds this company's data. One tier today: the shared database. */
export async function resolveRoute(_orgId: string): Promise<Route> {
  return { tier: "shared", database: SHARED };
}

/**
 * The ONLY way code reaches business data: one transaction, in the company's
 * database, with the company set for row-level security. The company comes from the
 * tenant context, so from the verified token, never from tool input.
 */
export async function forTenant<T>(ctx: { orgId: string; database: DatabaseName }, work: (tx: Tx) => Promise<T>): Promise<T> {
  // One span per transaction, named by the binding, never the connection string.
  return withSpan("db.transaction", { "db.binding": ctx.database, "stockroom.org_id": ctx.orgId }, () =>
    inCompanyTransaction(DATABASES[ctx.database]().connectionString, ctx.orgId, work),
  );
}
