# 0013 — RAG embeddings + base vector search

Status: Accepted (2026-06-23)

## Context

RAG MVP Phase 0 needs to turn chunks (0012) into vectors and retrieve them. The
investigation's Phase-0 recommendation is API embeddings + pgvector cosine +
metadata filters — no hybrid or reranking yet.

## Decision

Embed chunks with the **AI SDK `embedMany`** using **OpenAI
text-embedding-3-large at 1536 dimensions** (Matryoshka, to match the column),
store them per section in a `chunks` table, and retrieve with **pgvector cosine
similarity** plus an optional `source` filter. All TypeScript; `OPENAI_API_KEY`
is needed only at call time. `EMBEDDING_MODEL` selects the model, every row
records the model and width that produced its vector (`embedding_model`,
`embedding_dims`), and changing the model is a planned rebuild — the operator
enqueues the one-off `rag:reembed_all` and, until it completes, rows another
embedder made are outside every distance read (ADR-0237 D7, ADR-0024).

## Alternatives considered

- **Cohere embed-v4** was a comparable MVP option. OpenAI offered the
  simplest AI SDK integration. Switching providers would also require
  changing the client and rebuilding the embeddings.
- **Self-hosted ruri-v3 via TEI** could improve Japanese retrieval and keep
  data local, at the cost of operating inference infrastructure.
  [ADR-0024](0024-self-host-inference-tei.md) describes the optional TEI
  clients. The default in [embed.ts](../../packages/rag/src/embed.ts)
  still calls OpenAI.
- **Hybrid retrieval** adds exact token matches that cosine similarity
  can miss. [ADR-0021](0021-rag-hybrid-search.md) makes BM25 with reciprocal
  rank fusion opt-in for free search pending a measured gain. The matching
  engine uses BM25 whenever both `pg_search` and the BM25 index are present.
  Otherwise it uses vectors alone ([ADR-0103](0103-pg-search-is-an-optional-accelerator-the-match-path-capability-gates-its-bm25-leg-and-falls-back-to-vector-only.md)).
- **Reranking** costs latency and another model call. [ADR-0022](0022-rag-reranking.md)
  keeps the default reranker a no-op until metrics warrant the cost.

## Consequences

- `chunks` carries `(owner_type, owner_id, source, section, text, embedding,
embedding_model, embedding_dims)` with a partial HNSW cosine index per
  source (ADR-0191). [Dense retrieval](../../packages/rag/src/dense-retrieval.ts)
  filters by the running model and searches one source at a time. A search
  over both sources merges the two result sets.
- The vector width stays at 1536 pending evaluation on the golden dataset.
  [chunkResume and chunkJob](../../packages/rag/src/chunk.ts) split profiles
  and postings by section. Whether embedding a whole document in addition
  to those chunks would improve retrieval remains an open question.
