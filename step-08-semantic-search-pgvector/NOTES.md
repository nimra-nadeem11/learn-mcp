**Live MCP URL:** `https://learn-mcp-step-08.nimra-mcp.workers.dev/mcp`

> **Note (2026-12-26):** the Hyperdrive configs `learn-mcp-step-08` and `learn-mcp-step-08-dedicated-1` were deleted while building step 13. The Cloudflare free plan allows 10 Hyperdrive configs per account, and all 10 were in use by steps 08 to 12, so step 13's two databases could not get one. Since then the step 08 Worker still runs and still answers sign-in, but its data tools can't reach Neon. The code, tests and Neon branches are unchanged; recreating the two Hyperdrive configs (and putting their new ids in `cloudflare.config.ts`) would bring the live tools back.

> **Note (2026-12-26):** the D1 sign-in database `learn-mcp-step-08-auth` was also deleted, while building step 14. The free plan allows 10 D1 databases, all 10 were in use, and step 14 needs its own sign-in database. Since then the step 08 Worker can no longer sign anyone in. Creating a new D1 database, applying `migrations/` to it and putting its id in `cloudflare.config.ts` would bring sign-in back.

# Step 08 notes: Search by meaning with pgvector

Two new tools: `search_sales_policy` (answers from the company's own sales policies, citing document and line, or abstains) and `find_products` (finds products by what they are for, not by their names). Admins also get `add_policy_document`. Everything lives in the same Neon tables, under the same forced row-level security as the sales data.

## Setup

- **Own resources.** Worker `learn-mcp-step-08`, D1 `learn-mcp-step-08-auth`, KV `learn-mcp-step-08-settings`, a new `BETTER_AUTH_SECRET`, and Hyperdrive configs `learn-mcp-step-08` (shared) and `learn-mcp-step-08-dedicated-1` (retailer), both as `stockroom_app` with caching off.
- **Neon.** Branches `step-08` (live) and `step-08-dev` in the shared project and in the retailer's dedicated project. Every migration ran on the dev branches first.
- **New migrations.**
  - `0009_policy_search.sql`: `policy_documents`, `policy_passages` (one rule per row, `embedding vector(1024)`), a `description` and `description_embedding` on `products`, all with forced row-level security on `org_id`.
  - `0010_policy_vector_index.sql`: HNSW indexes (cosine) on both embedding columns.
- **Embeddings.** `bge-m3` on Workers AI (1,024 dimensions) through the `AI` binding in the Worker, and through the REST API in the loading scripts. Tests and CI use a small offline embedder, so they need no account.
- **Checks.** Typecheck clean, `npm test` 234 of 234 (the cross-tenant suite included), `db:check` no gaps on all four databases.

## Retrieval eval (`evals/retrieval.json`, runs in CI)

13 questions: 10 with a known answer (document and line) and 3 off-topic. Top 3 passages, cosine similarity (1 minus distance).

| Embedder | Threshold | Found in top 3 | Abstained correctly | Wrong abstentions |
| --- | --- | --- | --- | --- |
| `bge-m3` (live) | 0.56 | 10 of 10 | 3 of 3 | 0 |
| test embedder (CI) | 0.20 | 7 of 10 | 3 of 3 | 1 |

**How I chose 0.56.** The sweep (`npm run eval:retrieval -- --sweep`) put the weakest right answer at 0.598. I first chose 0.52, between the off-topic maximum (0.441) and 0.598. Then the live test in Claude found an off-topic question the set had missed: "paid leave on Eid" matched the Ramadan discount rule at 0.532 and was not abstained (Claude itself declined to use it). I added the question to the set, and moved the threshold to 0.56, the middle of the new gap (0.532 to 0.598). At 0.60 one right answer is lost, so the gap is narrow: more real questions will be needed before trusting it.

CI (`.github/workflows/step-08.yml`) runs the typecheck, the tests and `npm run eval:retrieval:ci`, which fails if found or abstained drops below `evals/baseline.json`.

## Products (`evals/products.json`)

7 requests in shoppers' words plus 2 off-topic, top 5 products.

| Threshold | Found | Abstained correctly | Unrelated products shown |
| --- | --- | --- | --- |
| 0.45 (first guess) | 7 of 7 | 0 of 2 | 17 |
| 0.51 (chosen) | 7 of 7 | 2 of 2 | 6 |

Off-topic requests scored up to 0.484 ("charging cable" matched the dish-washing bar) and the weakest right answer 0.540, so 0.51 sits in the gap. Still, "frying" ranks the Dishwash Bar (0.589) above Canola Oil, because both descriptions talk about oil and grease. So the tool tells the model to recommend only products whose description really matches and to quote it. Live in Claude, it suggested Canola Oil and Banaspati Ghee and left the Dishwash Bar out.

**Hybrid search: not added.** Searching by product code ("Black Tea 950g", "dishwash bar 3pk", "chakki atta 10kg"): search by meaning found all three at rank 1 (0.555, 0.634, 0.567); search by words also found all three, but matched none of the 9 ordinary requests. My decision: "Semantic search already finds all three product codes correctly, while hybrid search does not provide any additional benefit on the current test set. Therefore, semantic search alone is sufficient." Black Tea at 0.555 is close to the threshold, so I will check again with real product codes.

## Index and cost

- **EXPLAIN** (`npm run db:explain -- <org-id>`): with 16 passages the planner scans by `org_id` and sorts by distance, an exact search. After the HNSW index it still chose a sequential scan, and never used HNSW even with sequential scans turned off. At this size that is right. HNSW matters at tens of thousands of passages, and only when ORDER BY is the distance alone. Because HNSW filters by `org_id` after the search, a big company with many neighbours may need `hnsw.iterative_scan` or a partial index per company.
- **Cost.** A rule is about 20 words (30 tokens), so 1,000 passages are about 30,000 tokens, about 32 Workers AI neurons, about $0.0004, well inside the free 10,000 neurons a day. Storage is about 4.3 KB a row plus about 4 KB for HNSW, so 8 to 9 MB per 1,000 passages: the free 0.5 GB of Neon holds about 55,000.

## Live test companies

| Account | Company | Tier | Policies |
| --- | --- | --- | --- |
| `distributor@example.com` | Distributor Test's company | shared tables | distributor (new customer: at most 5%) |
| `retailer@example.com` | Retailer Test's company | dedicated Neon project | retailer (new customer: only 2%) |

The step-08 dedicated branch was a copy of step 7's, so it still held step 7's retailer company. Provisioning refused to put a second company there. I removed the old company from the step-08 branches only (step 7 is untouched), and changed `provision-dedicated.ts` to copy the demo data from the shared database, because a reused dedicated database no longer has it.

## What I tested live

| Test | Where | Result |
| --- | --- | --- |
| "A brand-new shop wants 15% off" as the distributor | Claude (`claude.png`) | At most 5%, cited (discounts, line 4), with lines 3 and 7 |
| "Paid leave on Eid" | Claude (`claude-abstain.png`) | Abstained, after the threshold moved to 0.56 and a redeploy |
| "Something for deep frying" | Claude | Canola Oil 5L and Banaspati Ghee, quoting their descriptions; no Dishwash Bar |
| The same 15% question as the retailer | ChatGPT (`chatgpt.png`) | Only 2%, cited (discounts, line 4), with lines 3 and 5. Each company saw only its own policy |
| "Paid leave on Eid" | ChatGPT (`chatgpt-abstain.png`) | Abstained |

ChatGPT's last line said the 15% could be asked for with a manager's approval, although line 4 allows a new customer only 2%. The tool returned the right rules; the conclusion was the model's. This is why every answer carries its citation: a person can read the rule.

## Tenant isolation

Passages and embeddings carry `org_id` under forced row-level security, read through `forTenant()` as `stockroom_app`. `test/search.test.ts` and `test/tenancy/cross-tenant.test.ts` prove that one company's search never returns another company's passage or product, on the shared tier and between the tiers. Live, the same question got 5% for the distributor and 2% for the retailer.


## Reflection

1. What I learned: I learned how to convert a user's question into an embedding and find the most relevant company policy using similarity search and a threshold.

2. What was difficult, and how I solved it: Sometimes the search matched a question with an unrelated policy. I learned that setting a proper similarity threshold helps the system avoid giving incorrect answers by using the abstain feature.

3. What I want to learn next: I want to learn how to add new policy documents using add_policy_document and test whether the search system can find the correct rules.
