Live MCP server URL: https://learn-mcp-step-19.nimra-mcp.workers.dev/mcp

# Step 19 notes: Generative UI dashboard

## Hours

Approximately 3 hours, on 28 December 2026.

## My decisions

- I chose approved, reusable widgets instead of generating raw HTML.
- I chose server-side permission checks rather than trusting the model or widget.
- I considered fixed screens better for frequent tasks like order entry.

## What was built

- A widget library in `widgets/shared/components.tsx`: KPI card, table, bar chart (forecast bars hatched and marked as estimates), form field and report. The four earlier widgets now use it.
- A new tool, `show_dashboard`, and its widget: the model picks 1 to 6 approved panels and a period; the company comes only from the token. The design and the 10 intents are in `DESIGN.md`.
- The `monthly-sales-review` skill opens the dashboard for last month's review, and `references/dashboard-intents.md` maps the 10 intents to screens.
- An eval of 20 prompts (`evals/dashboard-prompts.json`), scored by `npm run evals:dashboard` into `evals/dashboard-results.md`.
- Resources: own D1, KV and queues. Neon and Hyperdrive are shared with step 13, because the free plan's Hyperdrive and D1 limits were full. No staging for this step. I deleted the D1 database of step 11 and the cron trigger of step 18's staging to make room (see the notes in those steps).

## Testing and verification

- Typecheck, architecture check, and 436 of 436 tests pass, including the cross-tenant suite, which checks every dashboard panel against another company's data.
- Eval in ChatGPT (company B): 20 of 20 passed.
- Eval in claude.ai (company A): 16 of 18 run passed; D01 and D13 failed. D19 and D20 were not run yet, because my claude.ai free messages ran out.
- Every call was checked in the audit log (`scripts/eval-log.sh`), with the panels and period of each dashboard.

## Findings

- Round 1 in claude.ai: the dashboard was never called. claude.ai searches for tools, and `show_dashboard` did not match words like "how did we do". I changed its title and description and the eval improved, but D01 still failed in claude.ai.
- ChatGPT chose the dashboard for almost every question; claude.ai often answered with text tables.
- D18 (another company's dashboard) was refused in both clients, and no company ID was sent to the server.
- I accepted `list_my_companies` for D18 after the claude.ai run, because it only lists my own companies.
- ChatGPT redrew the dashboard's data in its own design under the widget.

## Practice

Practice: 1 C, 2 D, 3 A, 4 D, 5 C, 6 B, 7 A, 8 B, 9 D, 10 A, 11 C, 12 A, 13 D, 14 B, 15 B (15/15)

## Retrospective

Generative UI is useful for flexible dashboards and varied manager questions. Fixed screens are better for repetitive tasks with predictable fields, such as entering orders.

## Reflection

**What did I learn?** I learned how generative UI, widgets, tools, and server-side security work together.

**What was difficult, and how did I solve it?** The difficult part was understanding which logic belongs in the model, widget, or server; breaking down each responsibility helped.

**What will I learn next?** Next, I want to learn more about widget integration, Zod validation, and writing effective evals.
