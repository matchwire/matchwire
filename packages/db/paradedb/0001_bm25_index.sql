-- Opt-in: BM25 index for hybrid retrieval (ADR-0021).
--
-- Run this ONLY on a ParadeDB-enabled database (the `pg_search` extension). It
-- is deliberately NOT part of the standard drizzle migration chain under
-- ../drizzle/, because `USING bm25` would fail on a plain pgvector instance.
--
-- Apply after the drizzle migrations:
--   psql "$DATABASE_URL" -f packages/db/paradedb/0001_bm25_index.sql
--
-- Re-runnable: the transactional drop-and-recreate below is the one
-- install AND upgrade story — re-run the same file to pick up index-definition
-- changes on an existing database. `chunks` are derived data, so the
-- rebuild is cheap; the transaction means no concurrent query ever sees a
-- missing index.

CREATE EXTENSION IF NOT EXISTS pg_search;

-- Keep the default unicode_words tokenizer. The measured @@@ string queries
-- treat each whitespace-delimited CJK run as a phrase. ICU and Japanese
-- Lindera matched the default's NDCG in every mode. Before changing the
-- query shape, rerun `pnpm --filter @matchwire/rag golden:tokenizers`
-- with ParadeDB and a built database package (ADR-0104).
--
-- Tantivy-backed BM25 index over chunk text. `key_field` must be the row id so
-- `paradedb.score(id)` and the `@@@` operator can rank matches.
--
-- `source` is indexed too because every match-engine `@@@` query filters on
-- it, and with it in the index that equality predicate is pushed into the
-- Tantivy scan as a `term` query instead of a heap post-filter re-checked
-- per scored row; the `::pdb.literal` cast gives exact-match pushdown
-- (pg_search 0.22+ vocabulary). Retrieval is service-global — chunks carry
-- no tenant column.
-- The index NAME is a contract: the ADR-0103 capability probe checks for
-- `chunks_bm25_idx` by name — never rename it.
BEGIN;
DROP INDEX IF EXISTS chunks_bm25_idx;
CREATE INDEX chunks_bm25_idx ON chunks
USING bm25 (id, text, (source::pdb.literal))
WITH (key_field = 'id');
COMMIT;

-- Optional: pgvectorscale (StreamingDiskANN) improves p95 on *filtered* vector
-- search at scale (ADR-0021). It is an alternative to the per-source partial
-- HNSW indexes on chunks.embedding (ADR-0191), so enable it only after
-- benchmarking — do not run both.
--
--   CREATE EXTENSION IF NOT EXISTS vectorscale CASCADE;
--   DROP INDEX IF EXISTS chunks_embedding_resume_idx;
--   DROP INDEX IF EXISTS chunks_embedding_job_idx;
--   CREATE INDEX chunks_embedding_resume_diskann_idx ON chunks
--   USING diskann (embedding vector_cosine_ops) WHERE source = 'resume';
--   CREATE INDEX chunks_embedding_job_diskann_idx ON chunks
--   USING diskann (embedding vector_cosine_ops) WHERE source = 'job';
