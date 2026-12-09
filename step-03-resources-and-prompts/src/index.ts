import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. The handler holds no request data:
// on each request it calls the factory to build a fresh McpServer.
//
// The handler also owns `notify`, which sends list-changed notifications to
// clients holding a subscriptions/listen stream open on THIS handler. Its event
// bus lives in this Worker copy's memory, so a client listening on another
// copy won't hear it; clients also re-read the list on their own (see ttlMs).
const mcpHandler = createMcpHandler(
  () => createServer(() => mcpHandler.notify.resourcesChanged()),
  { route: "/mcp" },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    // A friendly hint for anyone who opens the Worker's URL in a browser.
    if (pathname === "/") {
      return new Response(
        "learn-mcp-step-03 is running. The MCP endpoint is at /mcp. Tools: list_notes, get_note, create_note, delete_note. Resources: note://{id}. Prompt: summarize_notes.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
