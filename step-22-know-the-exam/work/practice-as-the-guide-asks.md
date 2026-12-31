# Practice the guide asks for (section 6, "How to Prepare")

Written by me, without AI. For each element and competency: where I did it (step and file), live or read, and for a gap, where I will learn it.

## The build the guide asks for

### 1. A tool-using Claude agent or workflow (Agent SDK or a custom harness), with custom tools or an MCP server
- Where (step and file): my Stockroom MCP server with tools, from step 01 (hello world) and grown in every step to step 21
- Live or read: Live
- If a gap, where I will learn it:

### 2. Structured outputs
- Where (step and file): Zod schemas for every tool input and structuredContent in tool results, from step 02 (step-02-tool-design/src/notes.ts)
- Live or read: Live
- If a gap, where I will learn it:

### 3. Prompt caching
- Where (step and file): Not in my fork (no cache_control anywhere)
- Live or read: Read
- If a gap, where I will learn it: Part II bootcamp

### 4. An evaluation against a golden set
- Where (step and file): Step 17, step-17-testing-and-observability/evals/ (manual evaluation, evals/manual-pass.md)
- Live or read: Live
- If a gap, where I will learn it:

### 5. Deterministic guardrails
- Where (step and file): Step 06 (row-level security, step-06-neon-production/db/migrations/0006_row_level_security.sql) and step 16 (step-16-security-hardening/SECURITY.md)
- Live or read: Live
- If a gap, where I will learn it:

## The eight Foundations competencies (names from the guide)

### Competency 1: Deciding between workflow and agentic architectures
- Where (step and file): Step 13 (step-13-cloudflare-workflows/NOTES.md) and step 21 (step-21-capstone-mcp-app/NOTES.md, Extras we chose). I chose a Workflow over an agent.
- Live or read: Live
- If a gap, where I will learn it:

### Competency 2: Reading and writing correct Messages API interactions
- Where (step and file): Step 17 (step-17-testing-and-observability/scripts/run-evals.ts), one call pattern only
- Live or read: Partly live
- If a gap, where I will learn it: Part II (streaming, caching, batch)

### Competency 3: Diagnosing integration and agent failures from traces and error output
- Where (step and file): Step 17 (step-17-testing-and-observability/OBSERVABILITY.md, logs and traces)
- Live or read: Partly live
- If a gap, where I will learn it: Step 23 (fault drills on my own server)

### Competency 4: Calibrating an LLM-as-judge evaluator against human labels
- Where (step and file): Not in my fork
- Live or read: Read
- If a gap, where I will learn it: Part II

### Competency 5: Placing prompt-cache breakpoints
- Where (step and file): Not in my fork (no prompt caching)
- Live or read: Read
- If a gap, where I will learn it: Part II

### Competency 6: Revising a failing prompt
- Where (step and file): Step 17 (step-17-testing-and-observability/NOTES.md, C1 to C6: tool descriptions improved and retested)
- Live or read: Live
- If a gap, where I will learn it:

### Competency 7: Grounding answers in supplied documents
- Where (step and file): Step 08 (step-08-semantic-search-pgvector/claude-abstain.png: no rule close enough, so it abstained)
- Live or read: Live
- If a gap, where I will learn it:

### Competency 8: Selecting the right capability mechanism among tools, Skills, and MCP
- Where (step and file): Step 10 (step-10-skills-over-mcp/skills/monthly-sales-review/) and step 21 (step-21-capstone-mcp-app/NOTES.md, Extras we chose and Extras we leave out): skill vs tool vs MCP decisions
- Live or read: Live
- If a gap, where I will learn it:
