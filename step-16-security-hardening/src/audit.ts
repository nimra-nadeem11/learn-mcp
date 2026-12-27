import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant";

// Step 16, R12: one audit line per tool call, so "who did what, for which company,
// and what happened" can be answered later (book lesson 18.16).
//
// What a line holds: the request, company, user, their role at the time, the client
// app, the tool, when it ran, how long it took and the outcome. What it NEVER holds:
// the arguments or the result (they can carry customer names, phone numbers, CSV
// rows or a confirmation token), the access token, or any secret. Workers Logs keep
// these lines (observability is on in cloudflare.config.ts); search for "audit".

export type AuditOutcome = "ok" | "error" | "confirmation_asked" | "task_started" | "threw";

export interface AuditLine {
  event: "audit";
  at: string;
  requestId: string;
  orgId: string;
  userId: string;
  role: string;
  client: string;
  tool: string;
  outcome: AuditOutcome;
  durationMs: number;
}

/** The outcome of a tool result, read from its shape only, never its content. */
export function outcomeOf(result: unknown): AuditOutcome {
  const r = (result ?? {}) as { isError?: unknown; resultType?: unknown };
  if (r.resultType === "input_required") return "confirmation_asked";
  if (r.resultType === "task") return "task_started";
  return r.isError === true ? "error" : "ok";
}

export function writeAudit(line: AuditLine): void {
  console.log(JSON.stringify(line));
}

/**
 * Wraps every tool registered on this server AFTER this call, so no tool can be
 * added without an audit line. registerAppTool (widgets) goes through
 * server.registerTool too, so it is covered. Call it first in createServer.
 */
export function auditEveryTool(server: McpServer, tenant: TenantContext): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  // The SDK's overloads can't be re-declared generically here; the wrapper only
  // replaces the last argument (the handler) and passes everything else through.
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) => {
    const name = String(args[0]);
    const handler = args[args.length - 1] as (...a: unknown[]) => unknown;
    args[args.length - 1] = async (...callArgs: unknown[]) => {
      const started = Date.now();
      const base = { event: "audit" as const, at: new Date(started).toISOString(), requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, role: tenant.role, client: tenant.clientId, tool: name };
      try {
        const result = await handler(...callArgs);
        writeAudit({ ...base, outcome: outcomeOf(result), durationMs: Date.now() - started });
        return result;
      } catch (error) {
        writeAudit({ ...base, outcome: "threw", durationMs: Date.now() - started });
        throw error;
      }
    };
    return register(...args);
  };
}
