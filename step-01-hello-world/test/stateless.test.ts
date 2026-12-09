import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The handler accepts localhost by default, so the tests call it there.
const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

/** Sends one stateless tools/call request, the way a 2026-07-28 client does. */
async function callTool(id: number, name: string, args: Record<string, unknown>) {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      // A real client always sends Host. A direct call to the Worker in a test
      // doesn't, and the handler refuses requests without an allowed Host
      // (its protection against DNS rebinding), so the test sets it.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      // The spec asks clients to repeat the method and tool name in headers,
      // so a gateway can route a request without reading its body.
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        // No handshake: every request carries its own version and capabilities.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    id: number;
    result: { isError?: boolean; structuredContent?: { greeting?: string } };
  };
}

describe("stateless MCP server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User ${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same Worker.
    const replies = await Promise.all(names.map((name, i) => callTool(i + 1, "greet", { name })));

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.result.structuredContent?.greeting).toBe(
        `Hello, ${names[i]}! Welcome to Stockroom's MCP server.`,
      );
    });
  });

  it("returns a recoverable tool error for an unknown timezone", async () => {
    const reply = await callTool(99, "get_time", { timezone: "Asia/Lahore" });
    expect(reply.result.isError).toBe(true);
  });
});
