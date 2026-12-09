import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// When the model doesn't name a timezone, get_time answers in UTC: Stockroom's
// users are in many countries, so no single local time is a fair default.
const DEFAULT_TIMEZONE = "UTC";

// One schema per input and output: Zod gives the TypeScript type, the runtime
// check and the JSON Schema the client shows the model.
const greetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, for example \"Nimra\"."),
});

const greetOutput = z.object({
  greeting: z.string().describe("The greeting text."),
});

const getTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "An IANA timezone name, such as \"Asia/Karachi\" or \"Europe/London\". Leave it out to get the time in UTC.",
    ),
});

const getTimeOutput = z.object({
  timezone: z.string().describe("The IANA timezone the time is given in."),
  localTime: z.string().describe("The current date and time in that timezone, readable by a person."),
  utcIso: z.string().describe("The same moment in ISO 8601 format, in UTC."),
});

/**
 * The factory createMcpHandler calls on EVERY request. It builds a fresh
 * McpServer, so nothing from one request (or one user) can leak into another.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greets a person by name. Use this when the user asks you to say hello to someone or to greet them.",
      inputSchema: greetInput,
      outputSchema: greetOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time. Use this when the user asks what time or date it is, optionally in a city or timezone; pass the IANA timezone for that place (for Lahore or Karachi use \"Asia/Karachi\").",
      inputSchema: getTimeInput,
      outputSchema: getTimeOutput,
      // Not idempotent: the answer changes every second.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? DEFAULT_TIMEZONE;
      const now = new Date();

      let localTime: string;
      try {
        localTime = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // An unknown timezone throws a RangeError. Return a clear, recoverable
        // error so the model can retry with a valid name.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA timezone. Try a name like "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
        };
      }

      const result = { timezone: zone, localTime, utcIso: now.toISOString() };
      return {
        content: [{ type: "text", text: `It is ${localTime} (${zone}).` }],
        structuredContent: result,
      };
    },
  );

  return server;
}
