# ParadeDB (opt-in, hybrid search)

SQL here is **not** part of the standard drizzle migration chain — it needs the
ParadeDB `pg_search` extension and would fail on a plain pgvector database. It
backs the opt-in hybrid retrieval path (`hybridSearch` / `bm25Search`, ADR-0021)
and, where present, upgrades the match engine's retrieve to hybrid (ADR-0103).

## Enable

The dev/test database already runs the ParadeDB image
(`paradedb/paradedb:0.24.1-pg16`, a drop-in pgvector superset that also ships
`pg_search`) — see `compose.yaml` (ADR-0055). Only the BM25 index below is
opt-in. After the drizzle migrations:

```bash
psql "$DATABASE_URL" -f packages/db/paradedb/0001_bm25_index.sql
```

Hybrid stays opt-in until it clears the +5% NDCG gate vs. vector-only on the
golden dataset (`compareNdcg`). Until then, `search()` (vector-only) is the
default and needs none of this.

## Upgrade (index definition changes)

The file is **re-runnable**: a transactional drop-and-recreate, so re-running
the same `psql -f` command above upgrades an existing database to the current
index definition — no second file, no migration-chain entry. `chunks` are
derived data, so the rebuild is cheap, and the transaction leaves no
window without an index. The upgrade takes effect immediately for a database
that already had the index: the ADR-0103 capability probe keys on the index
NAME (`chunks_bm25_idx`, unchanged), and an already-true capability memo stays
true — no process restart needed. (Only _adding_ the index to a database that
never had it requires a restart, as below.)

The index carries `(source::pdb.literal)` so the match engine's `source`
equality filter is served inside the BM25 index scan (a Tantivy `term` query)
instead of a per-row heap re-check. Retrieval is service-global — `chunks`
carries no tenant column, so nothing else needs pushdown. Note: the
candidate-globalization migration's `DROP COLUMN tenant_id` implicitly drops
a pre-existing `chunks_bm25_idx` that still indexed the column — after
applying it to a ParadeDB database, the re-run of this file (and the process
restart below) is mandatory, not optional.

## Match engine (ADR-0103)

pg_search is an **optional accelerator** for matching, never a requirement:
`matchJobsForPerson` / `matchPersonsForJob` probe once per process for the
capability (the `pg_search` extension AND `chunks_bm25_idx`) and run hybrid
(dense + BM25) where it exists, dense-only everywhere else — same API, a
distinct `ranker_version` on the impressions log per mode. The probe result
is cached for the process lifetime, so **applying this SQL upgrades match
ranking to hybrid on the next process start** (restart after applying; there
is no runtime re-probe or env override).
