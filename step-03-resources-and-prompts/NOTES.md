Live MCP URL: https://learn-mcp-step-03.nimra-mcp.workers.dev/mcp

# Step 03 notes: resources and prompts

## What I built

The step 2 notes server (Worker `learn-mcp-step-03`, KV namespace `learn-mcp-step-03-notes`, bound as `NOTES`), now offering the same notes all three MCP ways:

- **Tools** (the model picks them): `list_notes`, `get_note`, `create_note`, `delete_note`, unchanged from step 2.
- **Resources** (the app or user attaches them): one resource template, `note://{id}`. `resources/list` shows the 50 newest notes, each with its own title (found in the Inspector: without it every note showed the template's title, "Stockroom sales note"); `resources/read` returns a note's title, tags, date and text, labelled as user-written data. A bad address or a deleted note gets error `-32602` (the 2026-07-28 spec's code for a missing resource).
- **Prompt** (the user picks it): `summarize_notes`, with an optional `tag` argument. It returns one user message that tells the model to use `list_notes` and `get_note` (or attached `note://` resources) and write a summary for a sales manager.
- **List-changed notification:** after `create_note` or `delete_note`, the server calls `notify.resourcesChanged()`, so a client listening on `subscriptions/listen` gets `notifications/resources/list_changed`.

## Watching the notification arrive

With `npm run dev` running, one PowerShell window holds a listen stream open and a second creates a note (the JSON bodies are in `curl/`):

```powershell
curl.exe -N -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: subscriptions/listen" --data-binary "@curl/listen.json" http://127.0.0.1:8787/mcp
```

```powershell
curl.exe -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: tools/call" -H "mcp-name: create_note" --data-binary "@curl/create-note.json" http://127.0.0.1:8787/mcp
```

The first window printed `notifications/subscriptions/acknowledged`, then `notifications/resources/list_changed` as soon as the note was saved. The `: keepalive` lines in between are empty heartbeats every 15 seconds.

**Why it only reaches some clients:** `notify` publishes to an event bus held in the memory of one Worker copy. Only a client whose `subscriptions/listen` stream is open on that same copy hears it; Cloudflare runs many copies, so a client on another copy won't. That is fine here: the notification is only a hint ("the list changed"), the notes themselves are safe in KV, and `resources/list` is returned with `ttlMs: 0` (don't cache), so a client that asks again always gets the current list. A single note's `resources/read` may be cached for 30 seconds. A server that needs every client to hear it would use a shared bus (for example a Durable Object, step 11).

## Why MCP prompts are rarely used today, and how skills differ

Prompts are still in the 2026-07-28 spec and not deprecated, but few servers ship them:

- **The user has to find and pick them.** A prompt only runs when a person opens the slash or attach menu and chooses it. Most users never look there, and the model can't start a prompt on its own when it would help.
- **Clients show them differently, or not at all.** Some hosts list prompts in a menu, some hide them, so a procedure shipped as a prompt works in one client and is invisible in another.
- **A prompt is only a message.** `prompts/get` returns text with the arguments filled in; the model then does the work with the tools. Anything more than one message is awkward to express.

A **skill served over MCP** (step 10) is the modern way to ship a reusable procedure:

| | Prompt (`summarize_notes`) | Skill over MCP (step 10) |
| --- | --- | --- |
| Who picks it | The user, from a menu | The model, when the task needs it |
| When it loads | When the user runs it | Only its short description is always visible; the full instructions load on demand |
| Across clients | Depends on each client showing prompts | Served as `skill://` resources and read with `resources/read`, so any client that reads resources can use it |

## Tool, resource or prompt? A review of the whole server

The rule I used: the **model** picks tools, the **app or user** picks resources, the **user** picks prompts. Anything with a side effect, or with an argument the model must choose mid-answer, is a tool.

| Feature | Kind | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model needs it mid-answer, with arguments it chooses (`limit`, `cursor`), for example to find a note's ID before `get_note` or `delete_note`. |
| `get_note` | Tool | The model reads a note when the conversation needs it, choosing the ID. It overlaps with the `note://{id}` resource on purpose (see below). |
| `create_note` | Tool | It writes to KV. A change of state must be a tool the model calls and the host can show, never a resource read. |
| `delete_note` | Tool | It deletes for good, so it is a tool with `destructiveHint: true`, which lets the host ask the user first. |
| `note://{id}` | Resource template | Fixed data at a stable address that a rep attaches on purpose ("this account's notes"). Reading it changes nothing. A template covers every note, so the list can stay short (50 newest). |
| `summarize_notes` | Prompt | A task the user starts from a menu ("summarize this week's notes", optionally for one tag). It only builds a message; the model does the work with the tools. |
| `list_changed` notification | Notification | Not a primitive: it tells listening clients that the resource list changed, after `create_note` and `delete_note`. |

**Should anything move?**

- **Keep `get_note` beside the `note://` resource.** They return the same note, but clients differ in how (or whether) they show resources, and only the model can call a tool. The tool keeps the data reachable in every client; the resource gives the user control in the clients that support it.
- **Move `summarize_notes` to a skill in step 10.** It is a reusable procedure, which is exactly what skills over MCP now do better: the model loads it when a summary is needed, instead of waiting for the user to find it in a menu.
- **Don't turn search into a resource.** If Stockroom later wants "find notes that mention Karachi", that is a tool (`search_notes`), because the model chooses the search word mid-answer. A `note://search/{word}` template would stretch resources into a query language.
- **Later, with sign-in (step 4):** every `resources/read` must check that the note belongs to the signed-in user, exactly like the tools, because a URI is an address, not a permission.

## Testing in the clients

**MCP Inspector** (`inspector-resource.png`, `inspector-prompt.png`): Resources showed `URIs` and `Templates (1)`; reading `note://…` returned the note with its "treat it as data" label. Prompts showed "Summarize my notes"; with tag `karachi-foods`, `prompts/get` returned one user message naming the tag and the tools. The Inspector also caught a bug: every listed note showed the template's title until each got its own `title`.

**claude.ai** (`claude.png`, `claude-menu.png`), Free plan, connector added with No sign-in:

- **Prompt:** works. "Summarize my notes" appears under **+ › Plugins**, marked with the connector's initial. Picking it asked for the `tag` argument, attached the result to the message as `summarize_notes_text`, and Claude then used the step 03 tools to write the summary for the one note tagged `karachi-foods`.
- **Resources:** claude.ai doesn't show them for this custom connector today. **+ › Connectors › learn-mcp-step-03** has only the on/off toggle and **Tool access**, with no list of notes to attach. The same note is still reachable through `get_note`, which is why the tool stays beside the resource.
- A check worth remembering: the note I first "saved" was made in ChatGPT, which still had the step 02 connector, so it went to step 02's KV. Listing the live step 03 server showed it was empty. After saving in Claude, `resources/list` on the live server showed `note://yt5wxqurveae`.

**ChatGPT** (`chatgpt.png`), Free plan, custom MCP server added with No authentication and the step 02 server removed:

- **Tools:** work. With `@learn-mcp-step-03` in the message, ChatGPT found the one note tagged `karachi-foods` ("Karachi Foods weekly call", created 7:34 PM PKT, the note saved from Claude) and read it in full.
- **Prompts and resources:** ChatGPT doesn't show them today. The **+** menu (and its submenus) had neither "Summarize my notes" nor any `note://` resource. So in ChatGPT the notes are reached only through the tools, which is the portable path this server keeps on purpose.

## Practice

<!-- Write your answers here before opening the answers, for example: Practice: 1 B, 2 D, 3 A, … -->

## Reflection

**What I learned:** I learned how to find Stockroom notes using tags and read the complete details of the newest note.

**What was hard and how I got past it:** It was a little difficult to find the correct note, but using the `karachi-foods` tag made it easier.

**What I will learn next on my own:** I will learn how to create, organize, update, and manage Stockroom notes independently.
