import { tracing } from "cloudflare:workers";

// Step 17: custom trace spans (Workers traces, cloudflare.config.ts observability.traces).
// Cloudflare already traces every fetch, KV read, D1 query and queue send by itself.
// These spans name OUR steps around them, so one trace reads "tool create_purchase_order ->
// db.transaction -> queue.send events" instead of a list of anonymous calls.
//
// Attributes are IDs and counts only: the company, the tool, the database binding,
// the queue's name. Never arguments, rows, names, emails or tokens (OBSERVABILITY.md).

export type SpanAttributes = Record<string, string | number | boolean>;

/** Runs `work` inside a named span; the span ends when `work` settles. */
export function withSpan<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    for (const [key, value] of Object.entries(attributes)) span.setAttribute(key, value);
    try {
      return await work();
    } catch (error) {
      // The error's name only: its message can quote a row or the SQL.
      span.setAttribute("error.type", (error as Error | null)?.name ?? "unknown");
      throw error;
    }
  });
}
