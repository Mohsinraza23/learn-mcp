-- Step 8: approximate nearest-neighbour (HNSW) indexes for search by meaning.
--
-- At the demo size (16 passages and 8 products per company) Postgres ignores
-- these and sorts every row of the company, which takes well under a
-- millisecond (see NOTES.md). They are here so the plan is ready when a
-- company's policies grow into the tens of thousands of passages.
--
-- vector_cosine_ops matches the <=> operator the search uses. An HNSW index
-- is only used for ORDER BY embedding <=> $vector LIMIT k, and the org_id
-- filter is applied to the candidates it returns, so set
-- hnsw.iterative_scan (pgvector 0.8+) if a big shared table starts returning
-- fewer than k rows for a small company.
-- Plain CREATE INDEX (not CONCURRENTLY) because migrations run in a
-- transaction; build them CONCURRENTLY by hand on a large live table.

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops);
