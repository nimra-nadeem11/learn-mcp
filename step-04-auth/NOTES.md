# Step 04 notes: Auth with Better Auth + D1

**Live MCP URL:** https://learn-mcp-step-04.nimra-mcp.workers.dev/mcp

## What I built

- The step 03 notes server now sits behind OAuth sign-in. Better Auth runs inside the same Worker, stores its data in D1 (`learn-mcp-step-04-auth`) and acts as the authorization server (`/api/auth`). `/mcp` is the protected resource.
- Without a token, `/mcp` returns **401** with a `WWW-Authenticate` header that points to `/.well-known/oauth-protected-resource/mcp`. That is how Claude and ChatGPT find the sign-in.
- Sign-in uses an email and password (my choice 1A). Signing up creates a personal company (a Better Auth organization), and the new user is its **admin**.
- The access token is a JWT. The server checks its signature, issuer, audience (`…/mcp`) and expiry, and it carries the company as `org_id`. On every request the server re-checks in D1 that the user is still a member of that company and reads their current role.
- Notes are stored per company and user under KV keys `org:<orgId>:user:<userId>:note:<id>`. Note resources use `cacheScope: "private"`.
- New tool `list_company_members`, for admins only. A member gets a clear 403 error.
- SSO (instruction 9) was skipped for now (my choice 2A).

## How each client registered

| Client | How it registered | Client ID |
| --- | --- | --- |
| MCP Inspector (local) | Dynamic Client Registration (DCR) | a random ID issued by the server |
| Claude (claude.ai) | Client ID Metadata Document (CIMD) | `https://claude.ai/oauth/mcp-oauth-client-metadata` |
| ChatGPT | Client ID Metadata Document (CIMD) | `https://chatgpt.com/oauth/client.json` |

I checked this in the `oauthClient` table of the live D1 database (column `clientDiscoveryId`). DCR stays enabled as a fallback for clients that don't support CIMD yet.

## Testing

- `npm test`: 27 tests pass in the Workers runtime. They cover the 401 challenge and the discovery documents, a tampered token, the token claims, notes kept apart between users and between companies, the admin-only tool (admin allowed, member refused), a removed member refused on the next call, and the CIMD fetcher (redirects 301/302/303/307/308 refused, 304 passed through, http and private addresses refused).
- MCP Inspector, locally: signed up, allowed access, `create_note` and `list_company_members` worked.
- Claude: added the connector with OAuth and signed in, then created and listed a note (`claude.png`, `claude-connected.png`).
- ChatGPT: added the custom MCP server with OAuth and signed in with the same account. It listed the note created from Claude and saved a new one (`chatgpt.png`).

## Security review (instruction 8)

- **Tokens:** only signed JWTs from our own issuer, meant for our `/mcp` audience and not expired, are accepted. Membership and role are read from the database on every call, never trusted from the token.
- **Redirect URIs:** must match exactly what the client registered. DCR accepts only https redirect URIs.
- **Secrets:** `BETTER_AUTH_SECRET` is a Wrangler secret in production and in the git-ignored `.dev.vars` locally. Only `.dev.vars.example` is committed.
- **CORS:** `*` only on the public OAuth paths (discovery, token, register, JWKS) and `/mcp`. The login, consent and company pages are not cross-origin and cannot be framed.
- **CIMD fetch:** our own fetcher fetches only https URLs on public addresses and never follows a redirect, so a client's metadata URL can't be used to reach internal addresses.
- **Rate limiting:** enabled and stored in D1, keyed by `cf-connecting-ip`.

## Practice

<!-- Your answer to the README's practice line goes here, in your own words. -->

## Project defence

<!-- Link to your defence video (up to 5 minutes, see SUBMITTING.md section 10). -->

## Reflection

1. Main ne kya seekha: Main ne seekha ke MCP server sign-in ke through users ko authenticate karta hai aur har user ke notes alag rakhta hai.

2. Kya mushkil laga, aur main us se kaise nikli: Mujhe Inspector mein Connecting ka issue aaya, lekin dobara connection try karke aage barhi.

3. Ab main apne aap aage kya seekhoongi: Main JWT tokens ke baare mein seekhoongi aur samjhoongi ke ye authentication mein kaise kaam karte hain.
