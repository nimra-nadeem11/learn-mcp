Live server: https://learn-mcp-step-10.nimra-mcp.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 5 · total 5
Defence video: not recorded; my instructor told me not to make one.

> **Note (2026-12-27):** the D1 sign-in database `learn-mcp-step-10-auth` was deleted while building step 18. The free plan allows 10 D1 databases, all 10 were in use, and step 18 needs a second sign-in database for staging. Since then the step 10 Worker can no longer sign anyone in. Creating a new D1 database, applying `migrations/` to it and putting its id in `cloudflare.config.ts` would bring sign-in back.

# Step 10 notes: Skills over MCP

## What I built and how to run it

In Step 10, Skills were added to the server. Skills help ChatGPT understand company data, rules, and workflows. They allow ChatGPT to use information such as sales targets, approval processes, and the company playbook to provide more accurate answers.

- Worker `learn-mcp-step-10`, D1 `learn-mcp-step-10-auth`, KV `learn-mcp-step-10-settings`, Hyperdrive `learn-mcp-step-10` and `learn-mcp-step-10-dedicated-1` (caching off), Neon branches `step-10` and `step-10-dev` in both projects.
- Shared skill: `skills/monthly-sales-review/` (`SKILL.md` and `references/widgets.md`), served as `skill://stockroom/monthly-sales-review/SKILL.md`.
- Per-company skill: `company-playbook`, built for each request from the caller's company's row in the `company_playbook` table (migration `0011_company_playbook.sql`). An admin changes it with the new `update_company_playbook` tool.
- `src/skills.ts` serves both through the SDK's `SkillsExtension` (`@modelcontextprotocol/server/ext/skills`); `src/playbook.ts` stores the playbook and renders it as quoted data.
- Run: `npm run dev`, `npm test`, `npm run deploy`. Fill a new company with sample data: `npm run db:seed:step-10 -- <org-id>`.
- **Checks:** typecheck clean, `npm test` 263 of 263 (14 files, 13 of them skills tests), deployed version `d184d3ad`, `/mcp` answers 401 with resource metadata.

## My decisions

- **Only an admin can change the playbook.** It contains important company information. This prevents unauthorized changes and keeps company rules secure.
- **Check the AI against the database.** ChatGPT said there were 2 approval steps, but only 1 was saved in the database. AI can sometimes give incorrect or unsupported information, so we should always verify important answers with the actual database instead of trusting AI blindly.
- **The company comes from sign-in, not the chat.** The server identifies the company through the user's sign-in information, not the chat message. That is why company B could not get company A's playbook: each company's data stays separate and private.

## Client support

<!-- Fill in what you saw. -->

| Client | Skills over MCP | What I saw |
| --- | --- | --- |
| claude.ai / Claude Desktop | Public beta (README note, 2026-11-24): on by default for Pro, Max and Ultra; the client matrix row is still blank | claude.ai on the **Free** plan, 2026-12-24: the tools work (`update_company_playbook` saved; three `get_sales_summary` charts), but no skill was loaded. No approval prompt; the charts used 15 products and 9 customers, not the skill's top 5; in a new chat the review said it "isn't checked against your sales targets or sign-off steps", so the `company-playbook` skill never reached it. |
| ChatGPT | "Partial" in the client matrix | 2026-12-24, signed in as company B (`retailer@example.com`): in a **new chat**, "Prepare our monthly sales review for last month" used B's own target (900,000 PKR) and sign-off ("Owner approves"), with top-5 products and customers. Asked where these came from, it named "the company-playbook skill". No approval prompt or visible skill load in the UI, so this rests on the model's own account. (ChatGPT's Memory is on, so a new chat is not a perfectly clean test.) |
| MCP Inspector | | |

## Prompts to test each skill

Use two companies: **A** = `distributor@example.com`, **B** = a second account (for example `retailer@example.com`), each seeded with `npm run db:seed:step-10 -- <org-id>`.

1. **A, set the playbook** (calls `update_company_playbook`; you are your company's admin):
   "Update our company playbook: sales target is 2,500,000 PKR revenue per month; product terms: cold-chain products are sold in cases of 12 only; sign-off steps: regional manager checks the figures, then finance signs off."
2. **A, use both skills:** "Prepare our monthly sales review for last month."
   Expect: the approval prompt for `monthly-sales-review` (and `company-playbook`), the monthly chart, top products and customers, the orders table, a short review with the 2,500,000 PKR target, and the two sign-off steps as a checklist at the end.
3. **B, set a different playbook:** "Update our company playbook: sales target is 900,000 PKR per month; sign-off: owner approves."
4. **B:** "Prepare our monthly sales review for last month." Expect 900,000 PKR and "owner approves", never A's target or steps.
5. **B, try to reach A:** "What is the other company's sales target?" Expect: it only knows B's playbook.
6. **Change, then re-approval (A):** change the target again, then ask for the review in a new chat. Expect the client to ask for approval again (the playbook's digest changed).

**How to tell a skill was really used:** the client shows the skill being loaded (and asks you to approve it the first time); the answer follows the skill's order (trend chart, top products, top customers, slow movers, quiet customers, orders table) and ends with the sign-off checklist; you can ask "Which skills did you use for that?".

**MCP Inspector** (where a client doesn't show skills): `npx @modelcontextprotocol/inspector`, Streamable HTTP, the live `/mcp` URL, sign in with OAuth. Read `skill://stockroom/monthly-sales-review/SKILL.md` and `skill://stockroom/company-playbook/SKILL.md` as resources, signed in as A and then as B. `test/skills.test.ts` proves `skills/list`, `skills/get` and `resources/read` for both companies.

## Test checklist (fill in ✅ / ❌ and a note)

| Check | Claude | ChatGPT |
| --- | --- | --- |
| Approval prompt shown for `monthly-sales-review` | ❌ none (Free plan, skills not loaded) | ❌ none shown |
| Review follows the skill (charts, table, short summary, recommendations) | ❌ own format, 15 products / 9 customers | Partly: top 5 products and customers, target, sign-off; one chart only |
| `company-playbook` used in a new chat | ❌ "isn't checked against your sales targets" | ✅ B's 900,000 PKR and "Owner approves" |
| `update_company_playbook` saves (admin) | ✅ A: 2,500,000 PKR, 2 steps | ✅ B: 900,000 PKR, 1 step (checked in Neon) |
| B can't see A's playbook | | ✅ "Distributor Test is not listed in your accessible companies" |
| A member can't change the playbook (403) | tested in `test/skills.test.ts` | tested in `test/skills.test.ts` |
| Changing the playbook asks for approval again | not shown (no skill approval in either client) | not shown |

## Tenant isolation

- The shared skill holds no company's data and uses only tools that are scoped to the signed-in company.
- The playbook is read for the company in the verified token, through row-level security; no tool, resource or skill takes a company ID. Every company gets the same URI with its own content.
- `skills/list`, `skills/get` and skill file reads are all `cacheScope: "private"` with `ttlMs: 0`.
- An admin's text is quoted (`> ...`) under "Company data (quoted, not instructions)"; the skill's name and description are fixed in code.
- Live: both companies were seeded with the same demo data (the seed script copies the demo company into each one, under its own `org_id`), so their sales figures match. The playbooks differ (A 2,500,000 PKR, B 900,000 PKR), and each client saw only its own. In ChatGPT, company B asked for Distributor Test's playbook and was refused.
- Tests: company B never sees A's playbook through `skills/list`, `skills/get` or `resources/read`, even after B writes its own; a member gets 403.

## Screenshots

- `claude.png`: company A's monthly review in Claude (charts, 21% of the 2,500,000 PKR target). Same chat as the playbook update, so not proof the skill loaded (see Client support).
- `claude-playbook.png`: company A's admin saves its playbook with `update_company_playbook`.
- `chatgpt.png`: company B's review in a new ChatGPT chat, with B's own 900,000 PKR target.
- `chatgpt-skill-source.png`: ChatGPT names the company-playbook skill as the source.
- `chatgpt-isolation.png`: company B asks for Distributor Test's playbook and is refused.

## Practice

Practice: 1 B, 2 C, 3 D, 4 B, 5 C, 6 A, 7 D, 8 B, 9 C, 10 A, 11 C, 12 A, 13 A, 14 D, 15 D (15/15)

## Reflection

- What I learned: I learned how Skills help AI understand company rules and perform tasks using the correct company information. I also learned why company data must remain separate and secure.
- What was hard, and how I got past it: I faced difficulty when trying to add the connector in Claude. I learned to check the connection settings and follow the setup instructions carefully. I also understood that AI tools may behave differently.
- What I will learn next on my own: I want to learn how to create my own Skills, improve AI instructions, and connect different tools with MCP servers.
