import type { TenantContext } from "./tenant";

/** A mistake the model can fix: its message says what was wrong and what to do. */
export class RecoverableError extends Error {}

/** A recoverable tool error: the model reads the text and can try again. */
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/** A 403-style answer for a member who calls an admin tool, or undefined for an admin. */
export function adminsOnly(tenant: TenantContext, action: string) {
  if (tenant.role === "admin") return undefined;
  return toolError(
    `Forbidden (403): only admins of your Stockroom company can ${action}, and your role is member. Nothing was changed. Ask an admin of your company.`,
  );
}

// After a lost connection we can't know whether a write was saved, so for a tool
// that writes, say how to find out instead of telling the model to repeat it.
const CHECK_FIRST: Record<string, string> = {
  create_order: "use list_orders to check whether the order was saved",
  update_company_settings: "use get_company_settings to check whether the change was saved",
  invite_member: "ask the user to check with the person they invited",
  remove_member: "use list_company_members to check whether they were removed",
  add_policy_document: "use search_sales_policy with a question about the document to check whether it was saved",
  bulk_import_orders: "use get_import_status without an importId to check whether the import started",
  start_sales_report: "use get_report_status without a runId to check whether the report started",
  generate_sales_report: "use get_report_status without a runId to check whether the report started",
  confirm_report: "use get_report_status with the runId to check whether the answer was received",
  cancel_sales_report: "use get_report_status with the runId to check whether the report was cancelled",
  approve_report: "use get_report_status with the runId to check whether the report was published",
  add_to_draft: "use view_draft to check whether the change was made",
  // Safe to repeat once checked: the order keeps the draft's ID, so a draft is never saved twice.
  submit_draft: "use view_draft: if the draft is still there, calling submit_draft again is safe, because a draft is never recorded twice",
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
