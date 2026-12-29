import { z } from "zod";
import type { Tx } from "./db";

// A company's own settings: when a purchase order needs a manager, how long it waits,
// and when a delivery counts as overdue. One small row in Neon, read in the same
// transaction as the work that needs it. There is no cache (NOTES.md: a KV copy would
// add up to a minute of staleness to save one indexed read).

export const settingsSchema = z.object({
  approvalThreshold: z.number().positive().describe("A purchase order of this total in PKR or more waits for a manager's approval; a smaller one is approved automatically."),
  approvalWaitDays: z.number().int().min(1).max(30).describe("How many days a purchase order waits for a manager, with a reminder each day, before it expires."),
  deliveryGraceDays: z.number().int().min(0).max(30).describe("Days after the expected delivery date before a sent purchase order is marked overdue."),
});
export type CompanySettings = z.infer<typeof settingsSchema>;

/** For a company that has never saved settings. */
export const DEFAULT_SETTINGS: CompanySettings = { approvalThreshold: 50_000, approvalWaitDays: 3, deliveryGraceDays: 2 };

interface SettingsRow {
  approval_threshold: string;
  approval_wait_days: number;
  delivery_grace_days: number;
}
const COLUMNS = "approval_threshold, approval_wait_days, delivery_grace_days";

function fromRow(row: SettingsRow): CompanySettings {
  return { approvalThreshold: Number(row.approval_threshold), approvalWaitDays: row.approval_wait_days, deliveryGraceDays: row.delivery_grace_days };
}

/** The company's settings, or the defaults. Row-level security limits it to the company set on `tx`. */
export async function getSettings(tx: Tx, orgId: string): Promise<CompanySettings> {
  const { rows } = await tx.query<SettingsRow>(`SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`, [orgId]);
  return rows[0] ? fromRow(rows[0]) : DEFAULT_SETTINGS;
}

/** Saves only the fields given. The caller has already checked that this is a manager. */
export async function updateSettings(tx: Tx, orgId: string, userId: string, change: Partial<CompanySettings>): Promise<CompanySettings> {
  // One statement, so two managers saving different fields can't undo each other.
  const { rows } = await tx.query<SettingsRow>(
    `INSERT INTO company_settings AS s (org_id, approval_threshold, approval_wait_days, delivery_grace_days, updated_by)
     VALUES ($1, COALESCE($2::numeric, $6::numeric), COALESCE($3::smallint, $7::smallint), COALESCE($4::smallint, $8::smallint), $5)
     ON CONFLICT (org_id) DO UPDATE SET
       approval_threshold  = COALESCE($2::numeric, s.approval_threshold),
       approval_wait_days  = COALESCE($3::smallint, s.approval_wait_days),
       delivery_grace_days = COALESCE($4::smallint, s.delivery_grace_days),
       updated_at = now(), updated_by = $5
     RETURNING ${COLUMNS}`,
    [
      orgId, change.approvalThreshold ?? null, change.approvalWaitDays ?? null, change.deliveryGraceDays ?? null, userId,
      DEFAULT_SETTINGS.approvalThreshold, DEFAULT_SETTINGS.approvalWaitDays, DEFAULT_SETTINGS.deliveryGraceDays,
    ],
  );
  return fromRow(rows[0]!);
}
