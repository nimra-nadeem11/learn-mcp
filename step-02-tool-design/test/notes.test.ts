import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The handler accepts localhost by default, so the tests call it there.
const MCP_URL = "http://localhost/mcp";
const PROTOCOL_VERSION = "2026-07-28";

type ToolReply = {
  id: number;
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    // `any` on purpose: the tests read only the few fields they check, and the
    // server's output schemas already validate the full shape.
    structuredContent?: Record<string, any>;
  };
  error?: { code: number; message: string };
};

let nextId = 1;

/**
 * Sends one stateless tools/call request, the way a 2026-07-28 client does.
 * Each call is a separate HTTP request, so it may be served by a fresh server:
 * anything that survives between calls must come from KV.
 */
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolReply> {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      // A direct call to the Worker in a test sends no Host, and the handler
      // refuses requests without an allowed Host (DNS-rebinding protection).
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as ToolReply;
}

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note across separate requests", async () => {
    const created = await callTool("create_note", {
      title: "Call with Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
      tags: ["Karachi-Foods", "follow-up"],
    });
    expect(created.result?.isError).toBeFalsy();
    const note = created.result?.structuredContent?.note;
    expect(note.id).toMatch(/^[a-z0-9]{12}$/);
    expect(note.tags).toEqual(["karachi-foods", "follow-up"]);

    const read = await callTool("get_note", { id: note.id });
    expect(read.result?.structuredContent?.note.body).toBe("Wants a price list on Friday.");

    const listed = await callTool("list_notes", {});
    const ids = listed.result?.structuredContent?.notes.map((n: { id: string }) => n.id);
    expect(ids).toContain(note.id);

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.result?.structuredContent?.deleted.id).toBe(note.id);

    const gone = await callTool("get_note", { id: note.id });
    expect(gone.result?.isError).toBe(true);
  });

  it("lists the newest note first and pages with a cursor", async () => {
    const first = await callTool("create_note", { title: "Older note", body: "First." });
    // IDs are based on the time in milliseconds, so wait a moment between notes.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await callTool("create_note", { title: "Newer note", body: "Second." });

    const page1 = await callTool("list_notes", { limit: 1 });
    expect(page1.result?.structuredContent?.notes[0].id).toBe(second.result?.structuredContent?.note.id);
    const cursor = page1.result?.structuredContent?.nextCursor;
    expect(cursor).toBeTruthy();

    const page2 = await callTool("list_notes", { limit: 1, cursor });
    expect(page2.result?.structuredContent?.notes[0].id).toBe(first.result?.structuredContent?.note.id);
  });

  it("returns a recoverable error that points to list_notes for an unknown ID", async () => {
    const reply = await callTool("delete_note", { id: "zzzzzzzzzzzz" });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toContain("list_notes");
  });

  it("refuses invalid input before the handler runs", async () => {
    const badId = await callTool("get_note", { id: "../secret" });
    const emptyTitle = await callTool("create_note", { title: "", body: "Text" });
    // The SDK checks the Zod schema first and returns a tool error the model
    // can read and fix, so the handler never sees the bad input.
    expect(badId.result?.isError).toBe(true);
    expect(badId.result?.content[0]?.text).toContain("12 lowercase letters and digits");
    expect(emptyTitle.result?.isError).toBe(true);
    expect(emptyTitle.result?.content[0]?.text).toContain("short title");
  });
});
