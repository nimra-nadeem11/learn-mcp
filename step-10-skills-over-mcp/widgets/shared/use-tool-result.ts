import { useState } from "react";
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";

// The one connection every Stockroom widget makes to its host, through the
// standard MCP Apps API only (nothing Claude-only or ChatGPT-only).
//
// The host renders the widget, then sends it the tool's result. The widget never
// fetches data itself: everything it shows came from a tool call that the server
// ran for the signed-in user's company.

export interface ToolResultState<T> {
  /** The connection to the host, for calling tools back (app.callServerTool). */
  app: App | null;
  /** The tool's structuredContent, once the host has sent it. */
  data: T | null;
  /** The arguments the model called the tool with (never a company: the server picks that). */
  input: Record<string, unknown>;
  /** The tool's text when it reported an error (isError), to show as is. */
  toolError: string | null;
  /** Set when the widget could not connect to the host at all. */
  connectError: Error | null;
}

export function useToolResult<T>(name: string): ToolResultState<T> {
  const [data, setData] = useState<T | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [input, setInput] = useState<Record<string, unknown>>({});

  const { app, error } = useApp({
    appInfo: { name, version: "0.10.0" },
    capabilities: {},
    // Handlers are set here, before the connection opens, so the first message
    // can't arrive before anyone is listening.
    onAppCreated: (created) => {
      created.ontoolinput = ({ arguments: args }) => setInput(args ?? {});
      created.ontoolresult = (result) => {
        const text = result.content?.find((c) => c.type === "text")?.text ?? null;
        if (result.isError) {
          setToolError(text ?? "The tool reported an error.");
          return;
        }
        setToolError(null);
        // structuredContent is the tool's outputSchema: the same data as the text,
        // in a shape the widget can draw.
        setData((result.structuredContent as T | undefined) ?? null);
      };
    },
  });

  // Follow the host's theme (light or dark), colours and fonts, and keep
  // following them if the user changes them while the widget is open.
  useHostStyles(app, app?.getHostContext());

  return { app, data, input, toolError, connectError: error };
}

/** The structuredContent of a tool the widget called itself, or the tool's error text. */
export function readCallResult<T>(result: { isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[] }): { data: T } | { error: string } {
  if (result.isError) {
    return { error: result.content?.find((c) => c.type === "text")?.text ?? "The tool reported an error." };
  }
  return { data: result.structuredContent as T };
}
