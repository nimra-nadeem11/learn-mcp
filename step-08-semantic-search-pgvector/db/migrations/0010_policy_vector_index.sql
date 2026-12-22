-- Step 8: an approximate nearest-neighbour index on the passage embeddings.
--
-- HNSW (hierarchical navigable small world) builds a graph over the vectors, so a
-- search visits a few hundred of them instead of comparing the question with
-- every one. vector_cosine_ops matches the <=> (cosine distance) the search uses.
--
-- At this size (a few dozen passages per company) it changes nothing: each
-- company's passages are found through the primary key (org_id first) and sorted
-- exactly, and EXPLAIN shows the planner ignores this index (npm run db:explain).
-- It starts to matter when one table holds tens of thousands of passages and a
-- search no longer narrows to a small slice first. Then remember two things:
--   * The search must ORDER BY the distance alone, with a LIMIT, for the index to
--     serve it; extra sort keys (document_id, line) stop it.
--   * HNSW filters by org_id AFTER finding neighbours, so with many companies in
--     one table a company can get fewer than three results. pgvector's
--     hnsw.iterative_scan setting, or a partial index per large company, fixes it.
-- The index is approximate: it can miss a true neighbour. The question set
-- (npm run eval:retrieval) is how you'd notice.

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

-- The same for product descriptions (find_products).
CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);
