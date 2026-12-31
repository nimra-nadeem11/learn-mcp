# CCDV-F blueprint mapped to my fork

The 24 objectives of the CCDV-F exam guide v1.1 and their domain weights, as listed in `docs/ccdv-f-skills-map.md` (which says they come from the guide). For each one: the file in my fork that shows it, whether I **built** it (live) or only **read** about it, and what I will study where my fork has nothing.

Every file named below was opened to check that it exists and shows what the row says. "Read" means I met it only in the book or the practice questions.

## Domain 1: Agents and Workflows (17%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 1.1 Architecture and Runtime Selection | `step-13-cloudflare-workflows/NOTES.md` (the six-step report Workflow, why each retry is safe); `step-21-capstone-mcp-app/NOTES.md`, "Extras we chose" (why a Workflow and a Queue, and why something simpler isn't enough) | Live (workflows only) | Agentic architectures, subagents and managed agent runtimes: Part II |
| 1.2 Agent SDK Construction and Hooks | None | Read | The book's Agent SDK chapter, and Part II |
| 1.3 Agent Pattern Diagnosis | None | Read | The book's agent-loop chapters, and Part II |

## Domain 2: Applications and Integration (20%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 2.1 Messages API Mechanics | `step-17-testing-and-observability/scripts/run-evals.ts` (calls `https://api.anthropic.com/v1/messages` with my MCP server attached and reads the model's `tool_use`) | Live (one call pattern) | Streaming, caching, batch, stop reasons, thinking: Part II (step 23 can build one) |
| 2.2 Application Boundary and Surface Behavior | `step-21-capstone-mcp-app/src/skills.ts` (`cacheScope: "private"`); `step-19-generative-ui-dashboard/src/dashboard-tools.ts` (every widget result also returns a text summary beside `structuredContent`); `claude.png` and `chatgpt.png` in steps 9 to 21 | Live | Other Claude surfaces (Claude Code, API, apps): the book |
| 2.3 Configuration and SDLC Integration | `CLAUDE.md` and `AGENTS.md` at the repo root; `.github/workflows/step-08.yml` to `step-21.yml` (CI); `step-18-deploy-and-test/RELEASE.md` (staging, then production); pinned versions in every `package.json` | Live | Model version pinning and prompt versioning: Part II |
| 2.4 Integration Resilience | `step-12-queues/cloudflare.config.ts` (`maxRetries: 3`, dead-letter queue); `step-13-cloudflare-workflows/src/reports.ts` (step retries with backoff, a clear "failed" reason); recoverable tool errors (`isError: true` with a clear message) in `step-02-tool-design/src/server.ts` | Live | Anthropic API error semantics and streaming events: Part II |

## Domain 3: Claude Code (8%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 3.1 Claude Code Operation | `step-00-readiness-check/NOTES.md` (check 7, working in Claude Code); every step built in Claude Code sessions | Live | Headless and streaming modes: the book |
| 3.2 Claude Code Customization and Extension | `.claude/skills/` (the bundled skills I used); `.claude/settings.local.json` (a deny rule for `git push`); `step-10-skills-over-mcp/skills/monthly-sales-review/` (a skill my server serves) | Live (partly) | Authoring a hook, subagent or plugin: step 23's Domain 3 drills |

## Domain 4: Eval, Testing, and Debugging (10%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 4.1 Evaluation Design | `step-08-semantic-search-pgvector/evals/` (retrieval set and `baseline.json`), run in CI by `.github/workflows/step-08.yml`; `step-17-testing-and-observability/evals/` (tool-choice prompts and baseline); `step-21-capstone-mcp-app/evals/eval-prompts.md` | Live | LLM-as-judge calibrated against human labels: step 23 option, Part II |
| 4.2 Failure-Mode Diagnosis | `step-17-testing-and-observability/OBSERVABILITY.md` ("When something breaks", and what the logs showed on 2026-12-27) | Live (partly) | Model failure modes (refusal, drift): the book; step 23's fault drills |

## Domain 5: Model Selection and Optimization (12%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 5.1 Generation Mechanics and Model Options | None | Read | The book's model chapters (tokens, context, sampling, thinking, effort), and Part II |
| 5.2 Model Tier Selection and Release Planning | `step-17-testing-and-observability/scripts/run-evals.ts` (`EVAL_MODEL` lets me rerun the same evals on another model) | Live (partly: no tier comparison done) | Comparing tiers on an eval set: Part II |
| 5.3 Cost Diagnosis and Optimization | None for model tokens (`step-20-billing-and-distribution/BILLING.md` prices infrastructure, not tokens) | Read | The book's cost lessons (caching, batching, token budgets), and Part II |

## Domain 6: Prompt and Context Engineering (15%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 6.1 Context Management for Long-Running Sessions | `step-06-neon-production/src/pages.ts` and `src/orders.ts` (paginated, small tool results) | Live (partly) | Compaction, pruning, subagents, fresh sessions: the book |
| 6.2 Prompt Revision | `step-17-testing-and-observability/NOTES.md` (C1 to C6: tool descriptions revised after the eval found wrong choices) | Live (descriptions only) | Revising a system prompt against an eval: the book |
| 6.3 Structured Output and Defensive Parsing | `step-02-tool-design/src/notes.ts` (Zod `z.object` schemas, structured content); `step-22-know-the-exam/scorer/src/scorer.ts` (Zod rejects a bad line) | Live | Parsing a model's own output defensively: the book |
| 6.4 Grounding and Source Citation | `step-08-semantic-search-pgvector/src/policies.ts` (`abstained` field) and `src/embedding.ts` (threshold); `claude-abstain.png` and `chatgpt-abstain.png` | Live | Nothing missing |

## Domain 7: Security and Safety (8%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 7.1 Prompt Injection and Jailbreak Defense | `step-16-security-hardening/test/injection.test.ts`; `step-16-security-hardening/SECURITY.md` | Live | Nothing missing |
| 7.2 Deterministic Guardrails and Least Privilege | `step-06-neon-production/db/migrations/0006_row_level_security.sql`; `step-16-security-hardening/SECURITY.md` ("Top risks", "Fix and proof"); `claude-refused.png` in step 16 | Live | Claude Code hooks as guardrails: step 23 |
| 7.3 API Key and Credential Handling | `step-16-security-hardening/.dev.vars.example` (`.dev.vars` is git-ignored, checked); `SECURITY.md` section 7, "Rotating secrets" | Live | Anthropic workspace and admin keys: the book |

## Domain 8: Tools and MCP (10%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 8.1 Tool Design and Response Shaping | `step-02-tool-design/TOOL-DESIGN.md` ("A bad tool and a good one", and why the good one is called correctly more often) | Live | My weakest objective in practice (8 misses): reread the tool-design lessons in chapter 17 |
| 8.2 MCP Server Development and Integration | `step-18-deploy-and-test/NOTES.md` (live production and staging `/mcp` URLs); OAuth from `step-04-auth/` on | Live | Local stdio servers: the book |
| 8.3 Capability Mechanism Selection | `step-10-skills-over-mcp/skills/monthly-sales-review/` and `NOTES.md`; `step-21-capstone-mcp-app/NOTES.md` ("Extras we chose", "Extras we leave out") | Live | Nothing missing |

## In short

- **Built in my fork:** 20 of 24 objectives, fully or partly.
- **Nothing in my fork:** 1.2 Agent SDK, 1.3 Agent pattern diagnosis, 5.1 Generation mechanics, 5.3 Cost (model tokens). These are honestly Part II.
- **Only partly:** 1.1, 2.1, 3.2, 4.2, 5.2, 6.1, 6.2.
