import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./router";
import { tenantKey, type TenantContext } from "./tenant";

// A company's own settings. Neon holds the truth; Workers KV holds a copy, so most
// reads skip the database. The key always starts with the company (tenantKey), so
// two companies can never share a cached copy.

export const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("The currency the company prefers, as a three-letter code such as PKR."),
  fiscalYearStartMonth: z.number().int().min(1).max(12).describe("The month the company's financial year starts, from 1 (January) to 12."),
  salesThreshold: z
    .union([z.number().positive().describe("An order total in PKR"), z.null().describe("No threshold set")])
    .describe("Orders of this total or more count as large orders for this company."),
  // Step 15: when a month's sales reach this, sales.threshold_reached is sent once for that month.
  monthlySalesTarget: z
    .union([z.number().positive().describe("A month's sales total in PKR"), z.null().describe("No monthly target set")])
    .describe("When a month's sales reach this total, the sales.threshold_reached event is sent once for that month."),
});
export type CompanySettings = z.infer<typeof settingsSchema>;

/** For a company that has never saved settings. Pakistan's financial year starts in July. */
const DEFAULTS: CompanySettings = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: null, monthlySalesTarget: null };

// If clearing the copy ever fails or races with a read, it still ends by itself.
const CACHE_SECONDS = 300;

interface SettingsRow {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: string | null;
  monthly_sales_target: string | null;
}
const COLUMNS = "currency, fiscal_year_start_month, sales_threshold, monthly_sales_target";

function fromRow(row: SettingsRow): CompanySettings {
  return {
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesThreshold: row.sales_threshold === null ? null : Number(row.sales_threshold),
    monthlySalesTarget: row.monthly_sales_target === null ? null : Number(row.monthly_sales_target),
  };
}

export async function getSettings(ctx: TenantContext): Promise<CompanySettings> {
  const key = tenantKey(ctx, "settings");
  // A cache that is down or holds something unexpected must not stop the tool.
  const cached = settingsSchema.safeParse(await env.SETTINGS_CACHE.get(key, "json").catch(() => null));
  if (cached.success) return cached.data;

  const row = await forTenant(ctx, async (tx) => (await tx.query<SettingsRow>(`SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`, [ctx.orgId])).rows[0]);
  const settings = row ? fromRow(row) : DEFAULTS;
  await env.SETTINGS_CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS }).catch(() => {});
  return settings;
}

/** Saves only the fields given. The caller has already checked that this is an admin. */
export async function updateSettings(ctx: TenantContext, change: Partial<CompanySettings>): Promise<CompanySettings> {
  const saved = await forTenant(ctx, async (tx) => {
    // One statement, so two admins saving different fields can't undo each other.
    // $6 and $10 say whether the threshold and the target were given, because null
    // is a real value for them ("remove it").
    const { rows } = await tx.query<SettingsRow>(
      `INSERT INTO company_settings AS s (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_by)
       VALUES ($1, COALESCE($2, $7), COALESCE($3::smallint, $8::smallint), $4::numeric, $9::numeric, $5)
       ON CONFLICT (org_id) DO UPDATE SET
         currency = COALESCE($2, s.currency),
         fiscal_year_start_month = COALESCE($3::smallint, s.fiscal_year_start_month),
         sales_threshold = CASE WHEN $6::boolean THEN $4::numeric ELSE s.sales_threshold END,
         monthly_sales_target = CASE WHEN $10::boolean THEN $9::numeric ELSE s.monthly_sales_target END,
         updated_at = now(), updated_by = $5
       RETURNING ${COLUMNS}`,
      [
        ctx.orgId, change.currency ?? null, change.fiscalYearStartMonth ?? null, change.salesThreshold ?? null, ctx.userId,
        change.salesThreshold !== undefined, DEFAULTS.currency, DEFAULTS.fiscalYearStartMonth,
        change.monthlySalesTarget ?? null, change.monthlySalesTarget !== undefined,
      ],
    );
    return fromRow(rows[0]!);
  });
  // After the commit: clearing it earlier would let a read put the old copy back.
  await env.SETTINGS_CACHE.delete(tenantKey(ctx, "settings")).catch(() => {
    console.error(JSON.stringify({ event: "settings_cache_not_cleared", requestId: ctx.requestId, orgId: ctx.orgId }));
  });
  return saved;
}
