Live MCP URL: https://learn-mcp-step-01.nimra-mcp.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A minimal remote MCP server on Cloudflare Workers with two read-only tools, `greet` and `get_time`, served at `/mcp` over Streamable HTTP with Cloudflare's stateless `createMcpHandler` and MCP SDK v2 (`@modelcontextprotocol/server`). No auth yet.

## Files

- `src/index.ts`: creates the MCP handler once, at module level, and routes `/mcp` to it (`/` returns a short hint, anything else 404).
- `src/server.ts`: the factory the handler calls on every request. It builds a fresh `McpServer` and registers the tools, so no request data is shared.
- `test/stateless.test.ts`: runs in the Workers runtime; sends 20 concurrent `greet` calls and checks each reply has its own name, and checks a bad timezone returns a recoverable tool error.
- `wrangler.jsonc`: Worker name `learn-mcp-step-01`, `compatibility_date` 2026-12-09 (UTC).

## Run, test and deploy (from `step-01-hello-world/`)

```powershell
npm install
npm run typecheck   # wrangler types && tsc
npm test            # vitest in the Workers runtime
npm run dev         # local server at http://127.0.0.1:8787/mcp
npm run deploy      # publishes https://learn-mcp-step-01.nimra-mcp.workers.dev/mcp
```

Inspect locally with `npx @modelcontextprotocol/inspector@2.18.0`, then add a server with transport **Streamable HTTP** and URL `http://127.0.0.1:8787/mcp`.

## What I tested

- MCP Inspector (local): listed both tools, called `greet`, called `get_time` with no timezone (answers in UTC) and with `Asia/Lahore` (tool error: not a valid IANA name; Pakistan is `Asia/Karachi`).
- Claude (claude.ai, custom connector, no sign-in): `greet` for Ali, and the time in Lahore. See `claude.png`.
- ChatGPT (custom MCP server as a plugin, no authentication): `greet` for Sara. See `chatgpt.png`.

## Troubleshooting I hit

- `wrangler` crashed with "access violation": the Microsoft Visual C++ Redistributable was too old (14.28). Installing the latest x64 version and restarting fixed it.
- First deploy failed because the account had no workers.dev subdomain. Running `npm run deploy` in my own PowerShell let Wrangler ask for one (`nimra-mcp`).
- The live URL took about 90 seconds to work after the subdomain was created (DNS).

## Practice

Practice:

## Reflection

- **What I learned:** I learned how to connect an MCP server using the `/mcp` route and understood the difference between `/sse` and `/mcp`.
- **What was hard, and how I got past it:** Finding the correct server URL and connecting it with the Inspector was a little difficult, but I followed the steps and tested the connection.
- **What I will learn next on my own:** I will learn more about MCP tools and practise building and testing MCP servers independently.
