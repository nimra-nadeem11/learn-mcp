# A bad tool and a good one

`src/bad-notes-tool.ts` holds `do_note`, a deliberately badly designed tool. The server never registers it. The well-designed tools are `get_note` and `delete_note` in `src/server.ts`. The model never reads the code, only the name, the description, the input schema and the annotations, so that is all this comparison looks at.

| | `do_note` (bad) | `get_note` / `delete_note` (good) |
| --- | --- | --- |
| **Name** | `do_note`: says nothing about the action, and no user says "do note", so a client that searches tool names for the user's words (claude.ai does) may never show it to the model | Verb plus noun, in the user's words: "get", "delete", "note" |
| **Description** | None, so the model guesses from the name | Says what it does, what it returns, when to use it and which tool to call first (`list_notes` for an ID) |
| **Granularity** | One tool for reading and deleting, picked by a free-text `what` | One tool per action, so each has its own schema and its own safety hints |
| **Input schema** | `what: string`, `x: unknown`: "remove", "show" or a number all get through | `id` must be 12 lowercase letters and digits, with `.describe()` text and a clear message when it doesn't match |
| **Annotations** | None, so the host can't tell a read from a delete | `get_note` is `readOnlyHint: true`; `delete_note` is `destructiveHint: true`, so the host can ask the user first |
| **Result** | `"ok"` after a delete, and JSON in the text for a read | A short text summary plus `structuredContent` that matches an output schema, including the note's ID and title |
| **Errors** | Throws `ERR_BAD_INPUT`, which tells the model nothing | `isError: true` with a next step: "No note has the ID … Call list_notes …" |
| **Untrusted text** | Returns user text with no label | Labels the note's text as data written by a user, not instructions |

## Why the good version gets called correctly more often

1. **It can be found.** The model can only choose among the tools the client shows it. Names and opening words that match how users talk ("save a note", "delete that note") are what a tool search matches.
2. **It can be chosen.** A description that says when to use a tool, and when to use a sibling instead, removes the guessing between similar tools.
3. **It can be called right.** A tight schema refuses a bad argument before the handler runs, with a message the model can fix in one retry.
4. **It is safe to call.** Separate read and delete tools with correct annotations let the host auto-approve reads and confirm deletes, which a single `do_note` tool can't allow.
5. **It recovers.** A recoverable error points to the next call, so one wrong ID doesn't end the conversation.
