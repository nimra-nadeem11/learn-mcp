Live MCP URL: https://learn-mcp-step-02.nimra-mcp.workers.dev/mcp

# Step 02 notes: Designing good tools

The step 1 server, refactored into a notes toolset for Stockroom's sales reps: `list_notes`, `get_note`, `create_note` and `delete_note`. The notes live in Workers KV (binding `NOTES`, namespace `learn-mcp-step-02-notes`), never in the Worker's memory, because Cloudflare runs many copies of the Worker and the next call may reach a copy that never saw the note.

## Files

- `src/notes.ts`: the KV store. One key per note (`note:<id>`), with a short summary in the KV metadata so `list_notes` can show a page without reading every note. IDs count down with time, so KV's alphabetical listing gives the newest note first.
- `src/server.ts`: the four tools, each with a Zod input and output schema, a description that says when to use it (and which tool to call first), annotations, a text summary plus `structuredContent`, and recoverable errors.
- `src/bad-notes-tool.ts`: a deliberately bad tool, `do_note`, for comparison only. Nothing registers it.
- `TOOL-DESIGN.md`: the bad tool compared with the good ones.
- `test/notes.test.ts`: runs in the Workers runtime: create, read, list and delete across separate requests; newest first and paging with a cursor; an unknown ID returns an error that points to `list_notes`; invalid input is refused before the handler runs.
- `wrangler.jsonc`: Worker `learn-mcp-step-02`, `compatibility_date` 2026-12-09 (UTC), the `NOTES` KV binding.

## Tool design choices

| Tool | Annotations | Notes |
| --- | --- | --- |
| `list_notes` | read-only, idempotent | Page of summaries (no full text), `limit` 1 to 50, `nextCursor` for the next page |
| `get_note` | read-only, idempotent | Full note; the text is labelled as data written by a user, not instructions (lesson 17.7) |
| `create_note` | not read-only, not idempotent | Title up to 100 characters, body up to 2,000, up to 5 lowercase tags; returns the new ID |
| `delete_note` | destructive, idempotent | Returns what was deleted; unknown ID gives "Call list_notes…" |

## Run, test and deploy (from `step-02-tool-design/`)

```powershell
npm install
npm run typecheck   # wrangler types && tsc
npm test            # vitest in the Workers runtime
npm run dev         # local server at http://127.0.0.1:8787/mcp (local KV, not the real one)
npm run deploy      # publishes https://learn-mcp-step-02.nimra-mcp.workers.dev/mcp
```

The KV namespace was created once with `npx wrangler kv namespace create learn-mcp-step-02-notes`.

## What I tested

- MCP Inspector (local): created a note, listed it (READ-ONLY label), read it, deleted it (DESTRUCTIVE label), then read it again and got the recoverable error "No note has the ID … Call list_notes …".
- Claude (claude.ai, custom connector, no sign-in), five prompts that don't name a tool:

| # | Prompt | Tool picked |
| --- | --- | --- |
| 1 | Add this to my Stockroom notes: Ali at Karachi Foods wants a price list on Friday. | `create_note` |
| 2 | Save another note: Sana from Lahore Traders asked for a demo next week. Tag it follow-up. | `create_note` |
| 3 | What notes do I have? | `list_notes` (see `claude.png`) |
| 4 | Show me the full Karachi Foods note. | `get_note` |
| 5 | Delete the Lahore Traders note. | `delete_note` |

- ChatGPT (custom MCP server, no authentication): "What notes do I have in Stockroom?" called `list_notes` and showed only the Karachi Foods note, because I had deleted the other one in Claude. Both apps read the same KV. See `chatgpt.png`.

## What I found: the first words of a description decide

My first prompt was "Note this down: Ali at Karachi Foods wants a price list on Friday." Claude answered as if it had saved the note, but the live KV was empty: it had used its own memory instead of `create_note`. The description started "Saves a new sales note … Use this when the user asks you to note, remember, record or save something", and "remember" matched Claude's memory feature. I changed every description to start with "the user's Stockroom (sales) notes" and dropped "remember", redeployed, refreshed the tools list in Claude, and from then on Claude called the right tool every time.

## Practice

Practice:

## Reflection

- **What I learned:** I learned how to manage notes in Stockroom, save customer information, and organize notes using titles and tags.
- **What was hard, and how I got past it:** At first, it was difficult to understand how to find and read saved notes. I got past it by using the available tools and following the steps carefully.
- **What I will learn next on my own:** I will learn how to create, organize, and manage customer records more efficiently and explore more Stockroom features.
