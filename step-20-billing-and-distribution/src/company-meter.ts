import { DurableObject } from "cloudflare:workers";

// Step 20: one company's monthly usage, in units (BILLING.md section 4).
//
// Why a Durable Object: every call for the same company reaches this one object,
// and it handles them one at a time. take() reads the month's count and adds to it
// in one synchronous step, so twenty calls at the same moment can't all read the
// same old count and all go through. A KV counter could be stale, and counting rows
// in Neon could race without a lock (book lesson 18.11).
//
// It holds counts only, never business data, and it doesn't know the plan: the
// caller passes the limit, read from Neon (through the cache) on every call.
// The object is named org:<orgId> (companyObjectName in src/tenant.ts), reached
// through companyMeter() in src/user-state.ts.

export type Take =
  | { allowed: true; used: number; limit: number; remaining: number }
  | { allowed: false; used: number; limit: number; remaining: number };

/** How many past months to keep: enough for "last month" questions, small forever. */
const KEEP_MONTHS = 3;

export class CompanyMeter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS usage (
        month TEXT    PRIMARY KEY,                  -- YYYY-MM, UTC
        units INTEGER NOT NULL CHECK (units >= 0)
      );
    `);
  }

  private used(month: string): number {
    const row = this.ctx.storage.sql.exec<{ units: number }>("SELECT units FROM usage WHERE month = ?", month).toArray()[0];
    return row?.units ?? 0;
  }

  /**
   * Takes `units` for `month` if they fit under `limit`. A refused call adds nothing,
   * so a company at its limit isn't pushed further over by retries.
   */
  take(month: string, units: number, limit: number): Take {
    const used = this.used(month);
    if (used + units > limit) return { allowed: false, used, limit, remaining: Math.max(0, limit - used) };
    this.ctx.storage.sql.exec(
      "INSERT INTO usage (month, units) VALUES (?, ?) ON CONFLICT (month) DO UPDATE SET units = units + excluded.units",
      month,
      units,
    );
    this.ctx.storage.sql.exec("DELETE FROM usage WHERE month NOT IN (SELECT month FROM usage ORDER BY month DESC LIMIT ?)", KEEP_MONTHS);
    return { allowed: true, used: used + units, limit, remaining: limit - used - units };
  }

  /** The month's units so far, for get_my_plan. */
  usage(month: string): number {
    return this.used(month);
  }
}
