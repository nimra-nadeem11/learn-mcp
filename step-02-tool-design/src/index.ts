import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. The handler holds no request data:
// on each request it calls createServer() to build a fresh McpServer.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    // A friendly hint for anyone who opens the Worker's URL in a browser.
    if (pathname === "/") {
      return new Response("learn-mcp-step-02 is running. The MCP endpoint is at /mcp. Tools: list_notes, get_note, create_note, delete_note.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
