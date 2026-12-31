# 0029 — Managed Postgres: Neon

Status: Accepted (2026-06-24)

## Context

The data layer is Postgres + pgvector + Drizzle (ADR-0010). For matchwire's own
managed production we need a host that fits a bursty RAG workload (vector search
spikes CPU, then idles) without paying for an always-on box.

## Decision

Host on **Neon** (serverless Postgres with pgvector / HNSW). Storage and compute
are separated, so it autoscales to bursty vector search and scales to zero after
idle — matching the RAG spike-then-idle pattern. On-demand database branches give
isolated copies for re-evaluating embeddings against production-shaped data
without touching prod; deployed dev and PR previews use Railway Postgres as
specified by ADR-0088. Drizzle connects via `drizzle-orm/node-postgres` (no
@neondatabase driver dependency), and Neon is host-agnostic — it connects over
standard Postgres from the Railway containers (ADR-0028).

Migrations: never `drizzle-kit push` in production — `drizzle-kit generate` →
review the SQL → `db:migrate` in CI. The apply is `packages/db`'s own script
around drizzle-orm's migrator, so the CI log carries the database's state
before and the failing statement after; drizzle-kit stays the generator.

Self-host distribution can't ship Neon (its core is source-available, managed-
only), so the self-host story points at a plain PostgreSQL + pgvector container
(or Supabase) — a two-track stance consistent with ADR-0027.

## Alternatives considered

- **Supabase**: a full platform (auth/storage/realtime) and fully self-hostable,
  but we use Drizzle and don't need PostgREST/auth — Neon as plain serverless
  Postgres is the better fit. Still referenced for the self-host track.
- **Plain RDS / managed PG box**: no scale-to-zero or branching; pricier for an
  intermittent workload.

## Consequences

- Cheap for intermittent load (scale-to-zero) with isolated on-demand eval branches.
- Production code paths must tolerate cold starts after idle.
- The self-host track ships a different Postgres (plain pgvector container), so
  the schema/migrations must stay portable.
