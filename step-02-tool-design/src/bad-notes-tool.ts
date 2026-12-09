// ⚠️ A DELIBERATELY BAD tool, kept only for comparison (see TOOL-DESIGN.md).
// Nothing imports this file, so the deployed server never lists this tool.
// Compare it with get_note and delete_note in server.ts.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    // Vague name: it doesn't say what it does, and users never say "do note".
    "do_note",
    {
      // No title, no description: the model has to guess from the name.
      // Loose schema: any string for "what", any value for "x". A typo like
      // "remove" or "show" gets through and fails deep in the handler.
      inputSchema: z.object({ what: z.string(), x: z.unknown() }),
      // No annotations: the host can't tell a read from a delete, so it
      // must treat every call as risky (or, worse, as safe).
    },
    async ({ what, x }) => {
      // One tool does reads AND deletes, so they share one set of hints.
      if (what === "get") return { content: [{ type: "text", text: JSON.stringify({ todo: x }) }] };
      if (what === "delete") return { content: [{ type: "text", text: "ok" }] }; // "ok": deleted what?
      // An opaque error: nothing the model can act on.
      throw new Error("ERR_BAD_INPUT");
    },
  );
}
