# evals/

Two kinds of eval live here.

**Tool-choice evals (step 17).** Does the model pick the right tool, arguments and widget for a realistic request?

- `prompts.json`: 30 requests from a sales manager (admin) and staff (member), each with the expected tool, the arguments that must be there, the widget, and whether it is read-only.
- `manual-pass.md`: the same 30 prompts typed by hand in claude.ai (or Claude Desktop) and ChatGPT, with first-pass and final results per client. This is the zero-cost route: it replaces the automated run when there are no Claude API credits (see `NOTES.md`).
- `npm run evals` (`scripts/run-evals.ts`): the automated run, for when a Claude API key with credits is in `.dev.vars`. Part 1 sends every prompt with the server's own `tools/list` definitions and records the tool the model chose, running nothing. Part 2 attaches the server through the Claude API's MCP connector with only read-only tools enabled, so the tools really run. It writes `results/automated-<date>.md`.
- `test/contract.test.ts` pins the tool names, descriptions and annotations these evals were run against. When a description changes on purpose, update that snapshot and run the evals again.

**Retrieval evals (step 8).** `retrieval.json`, `products.json`, `product-codes.json`, `baseline.json` and `evaluate.ts`, run by `npm run eval:retrieval` and, with the test embedder, in CI.
