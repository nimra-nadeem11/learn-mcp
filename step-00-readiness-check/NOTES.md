# Step 00: Readiness check, my notes

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v24.22.3 |
| npm | 11.19.1 |
| Git | 2.55.0.windows.3 |
| Wrangler | 4.172.1 |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes. I committed, tagged `step-00-done` and pushed in GitHub Desktop myself | Nothing needed |
| 2. The terminal | Yes, I ran the commands myself, and a new window printed nothing. Claude explained why: a variable set with `$env:` lives only in that window's process | Nothing needed |
| 3. Reading TypeScript | Yes, on a second try. Claude explained the first test, then taught types, signatures, object types, Zod and `await` in chat, and I answered a new test (`requestRefund`) myself, all three right | Claude's lessons in chat. Book sections still to read: 13.1, 13.3, 13.6, 14.2, 14.4, 14.5, 14.8, 14.9 |
| 4. HTTP, JSON and APIs | Yes, on a second try. First I ran `curl.exe` and Claude helped me find `200 OK`, `application/json` and `"default_branch": "main"`. Then I ran it on a repo that doesn't exist and found `404 Not Found`, `application/json` and `"message": "Not Found"` myself, and explained the `Authorization: Bearer` header | Book section still to read: 14.7 |
| 5. SQL basics | Yes, on a second try. Claude explained the first test, then taught keys, `SELECT` and `WHERE`, `JOIN`, and `GROUP BY` with `SUM` in chat, and I answered a new test (customers and orders) myself, all right | Claude's lessons in chat. Book sections still to read: 19.2, 19.3 |
| 6. Keeping secrets safe | Yes, on a second try. Claude explained the first test, then taught `.dev.vars`, `wrangler secret put`, `.dev.vars.example` and rotating a leaked key in chat, and I answered a new test (a leaked Neon connection string) myself, all right | Claude's lessons in chat. Book sections still to read: 14.7, 17.8, field guide F0, F1, F6 |
| 7. Working with Claude in a Claude project | Yes, in the Code tab of Claude Desktop (the fallback). I started the `build-mcp-server` skill myself, and `git push` is denied in my local permission settings | Nothing needed |

## Reflection

- What I learned: SQL.
- What was hard, and how I got past it: TypeScript. Claude explained it.
- What I will learn next on my own: TypeScript.
