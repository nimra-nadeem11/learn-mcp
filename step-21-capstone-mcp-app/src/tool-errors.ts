import type { TenantContext } from "./tenant";

/** A mistake the model can fix: its message says what was wrong and what to do. */
export class RecoverableError extends Error {}

/** A recoverable tool error: the model reads the text and can try again. */
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/** A 403-style answer for staff who call a manager's tool, or undefined for a manager. */
export function managersOnly(tenant: TenantContext, action: string) {
  if (tenant.role === "admin") return undefined;
  return toolError(
    `Forbidden (403): only managers of your Stockroom company can ${action}, and your role is staff. Nothing was changed. Ask a manager of your company.`,
  );
}

// After a lost connection we can't know whether a write was saved, so for a tool
// that writes, say how to find out instead of telling the model to repeat it.
const CHECK_FIRST: Record<string, string> = {
  record_stock_movement: "use list_products with the SKU to check whether the quantity changed",
  create_purchase_order: "use list_purchase_orders with status draft to check whether the order was created",
  submit_purchase_order: "use get_purchase_order to check its status",
  approve_purchase_order: "use get_purchase_order to check its status",
  reject_purchase_order: "use get_purchase_order to check its status",
  cancel_purchase_order: "use get_purchase_order to check its status",
  // Safe to repeat once checked: a purchase order is received once, never twice.
  receive_purchase_order: "use get_purchase_order: if it is still sent, calling receive_purchase_order again is safe, because an order is never received twice",
  update_company_settings: "use get_company_settings to check whether the change was saved",
  update_reorder_playbook: "use get_reorder_playbook to check whether the change was saved",
  invite_member: "ask the user to check with the person they invited",
  remove_member: "use list_company_members to check whether they were removed",
  import_stock_csv: "use get_import_status without an importId to check whether the import started",
};

/**
 * Turns a failure into an error the model can act on. A mistake in the request
 * comes back with its explanation. Anything else is ours: the model gets one plain
 * sentence, and the log gets the request, tool, company, database and error CODE.
 * Never the message: it can quote a row's values, the SQL or the host (lesson 19.10).
 */
export function toolFailure(tool: string, tenant: TenantContext, error: unknown) {
  if (error instanceof RecoverableError) return toolError(error.message);
  const code = (error as { code?: unknown } | null)?.code;
  console.error(
    JSON.stringify({ event: "tool_database_error", requestId: tenant.requestId, tool, orgId: tenant.orgId, database: tenant.database, code: typeof code === "string" ? code : "unknown" }),
  );
  const check = CHECK_FIRST[tool];
  return toolError(
    check ? `Stockroom didn't confirm the change. Before trying again, ${check}.` : "Stockroom didn't answer just now. Wait a few seconds and try the same call again.",
  );
}
