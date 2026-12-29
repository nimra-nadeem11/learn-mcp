import { env } from "cloudflare:workers";
import { inCompanyTransaction, type Tx } from "./db";
import { withSpan } from "./tracing";

// The tenant router: the ONLY file that knows there is more than one database.
// Small companies share one, kept apart by row-level security. A company on the
// enterprise tier has its own Neon project. Tools call forTenant() and can't tell.

export type Tier = "shared" | "enterprise";

// Every database this Worker can reach, by the name of its Hyperdrive binding. The
// list is written out, so a wrong name in the tenants table can't reach any other
// binding. A new dedicated company needs a line here and in cloudflare.config.ts.
const DATABASES = {
  HYPERDRIVE: () => env.HYPERDRIVE,
  HYPERDRIVE_DEDICATED_1: () => env.HYPERDRIVE_DEDICATED_1,
};
export type DatabaseName = keyof typeof DATABASES;
const SHARED: DatabaseName = "HYPERDRIVE";

export interface Route {
  tier: Tier;
  database: DatabaseName;
}

/** The tenants table names a database this Worker doesn't have. */
export class UnknownDatabaseError extends Error {}

/**
 * Looks the company up in the tenants table, which lives in the shared database.
 * No row means the shared tier, so a new sign-up works straight away. A row we
 * can't follow is an error: falling back to the shared database would break the
 * promise made to a company that has its own.
 */
export async function resolveRoute(orgId: string): Promise<Route> {
  const row = await inCompanyTransaction(DATABASES[SHARED]().connectionString, orgId, async (tx) => {
    const { rows } = await tx.query<{ tier: Tier; database_binding: string }>("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId]);
    return rows[0];
  });
  if (!row) return { tier: "shared", database: SHARED };
  if (!Object.hasOwn(DATABASES, row.database_binding)) throw new UnknownDatabaseError(`No database binding for company ${orgId}`);
  return { tier: row.tier, database: row.database_binding as DatabaseName };
}

/**
 * The ONLY way a tool reaches business data: one transaction, in the company's own
 * database, with the company set for row-level security. Both come from the
 * tenant context, so from the verified token, never from tool input.
 *
 * The company is set in a dedicated database too. With one company inside it looks
 * needless, but a wrong route then finds no rows instead of someone else's.
 */
export async function forTenant<T>(ctx: { orgId: string; database: DatabaseName }, work: (tx: Tx) => Promise<T>): Promise<T> {
  // Step 17: one span per transaction, named by the binding, never the connection string.
  return withSpan("db.transaction", { "db.binding": ctx.database, "stockroom.org_id": ctx.orgId }, () =>
    inCompanyTransaction(DATABASES[ctx.database]().connectionString, ctx.orgId, work),
  );
}

/**
 * Step 20: a transaction in the SHARED database for this company, for its plan and
 * payments (company_plans, checkout_sessions, stripe_events). Billing is kept in one
 * place even for a company with its own database, so the Stripe webhook never has to
 * know which database a company uses. Row-level security still applies.
 */
export async function forBilling<T>(orgId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  return withSpan("db.transaction", { "db.binding": SHARED, "stockroom.org_id": orgId, "stockroom.purpose": "billing" }, () =>
    inCompanyTransaction(DATABASES[SHARED]().connectionString, orgId, work),
  );
}
