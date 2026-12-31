# 0010 — Data layer: Postgres + pgvector + Drizzle

Status: Accepted (2026-06-23)

## Context

matchwire joins structured metadata (salary, location, skills) with vector
embeddings (resumes, job postings) and needs typed schema plus migrations.
ADR-0001 is TypeScript-first.

## Decision

**PostgreSQL + pgvector (HNSW) + Drizzle ORM** (`packages/db`), via the
`node-postgres` driver. Embedding columns are `vector(1536)` with HNSW cosine
indexes; `Resume` / `JobPosting` (`@matchwire/schema`) are stored as typed
`jsonb`. Migrations are generated and applied with Drizzle Kit. The client reads
`DATABASE_URL`, so the host (local docker, Supabase / Neon, or RDS) stays
swappable.

## Alternatives considered

- **Dedicated vector DB (Qdrant / Pinecone / Weaviate)**: better at very large
  scale, but adds a second store to keep in sync. pgvector handles < 10M vectors
  and keeps the metadata join in one transactional DB. The retrieval layer can move to a separate store later.
- **Prisma**: heavier, a codegen step, and weaker raw-SQL / vector ergonomics than
  Drizzle's `vector` type and `cosineDistance` helpers.
- **postgres.js / Neon serverless driver**: fine for edge; node-postgres suits a
  self-hosted Node server (the AGPLv3 / self-host thesis). Swappable later.

## Consequences

- Retrieval joins vectors and structured data in the same store.
- If filtered searches slow down or the index approaches 10 million vectors,
  evaluate pgvectorscale and a dedicated vector database.
