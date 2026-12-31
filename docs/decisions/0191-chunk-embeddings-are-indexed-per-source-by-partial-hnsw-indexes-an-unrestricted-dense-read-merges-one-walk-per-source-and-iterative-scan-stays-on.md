# 0191 — Chunk embeddings are indexed per source by partial HNSW indexes, an unrestricted dense read merges one walk per source, and iterative scan stays on

Status: Accepted (2026-08-23)

## Context

Dense retrieval over `chunks` (ADR-0021, ADR-0072) always asks for chunks of
ONE document kind: matching reads the counterpart's source in both directions
(a person's jobs, a job's persons), and the candidate's job search reads jobs.
Only the free-text search surface may leave `source` unspecified, and there it
means "both kinds", not "no filter".

A single HNSW index over every chunk answers a single-source query by walking
the mixed graph and discarding the other source's neighbours AFTER the walk.
That post-filter has a silent failure mode: pgvector's iterative scan stops at
`hnsw.max_scan_tuples`, so a query whose nearest neighbours are dominated by the
other source returns fewer rows than `LIMIT` with no error — a pool that
under-fills exactly when the two sources' embedding regions overlap, which is
the regime matching lives in. The planner also cannot help: a `source` filter
on a mixed index is never an index condition for HNSW, only a recheck.

The index path itself depends on a second setting. A non-iterative HNSW scan
yields at most `hnsw.ef_search` tuples (default 40), so any pool larger than
that silently truncates — measured in the order-by repair that made the index
path reachable at all: sixty matching rows behind the index, `LIMIT 60`,
iterative scan off → 40 rows; `hnsw.iterative_scan = strict_order` → 60. The
pool sizes this engine asks for (over-fetch multiples of the caller's limit)
routinely exceed 40, and `ef_search` is a static, bounded setting that cannot
follow a per-query `LIMIT`.

## Decision

- `chunks.embedding` carries one PARTIAL HNSW index per chunk source, each
  with the predicate `source = '<that source>'`, and no mixed index. A source
  added to the chunk vocabulary adds its partial index in the same change; the
  schema's index list and the database-level index pin are the registry.
- The dense query builder takes a REQUIRED source and embeds it as a SQL
  LITERAL drawn from a closed table keyed on the source union — not a bind
  parameter, because a partial index's predicate must be provable from the
  query text under a generic plan, and a parameter is not. The table lookup is
  the runtime check: a value outside it throws before any SQL exists, and a
  source missing from the table fails typecheck.
- The fetch boundary keeps `source` OPTIONAL for callers. Given a source it
  issues one walk; given none it issues one walk per source (each with the
  caller's `LIMIT`, in one transaction) and merges in memory: the best-first
  order (similarity descending, chunk id ascending) over the concatenation,
  cut at `LIMIT`. An unrestricted read is therefore the global top `LIMIT`
  across sources — never a per-source allotment — and its ties are decided by
  id regardless of source. The public search contract's optional `source` is
  unchanged.
- The single-source query for jobs also requires that the chunk's job is
  published (ADR-0082) and recruiting (ADR-0234). Like the embedder's predicate, this is a recheck during
  the walk, not an index condition, and the iterative scan walks on until
  `LIMIT` rows pass, bounded by `hnsw.max_scan_tuples`. It is a scalar
  subquery that reads `jobs` by id, because the planner cannot turn that into a
  join and so keeps the index order. The reindex removes the chunks of an
  unpublished job. It keeps those of a job that stopped recruiting, because the
  job can reopen without a save, so the walk passes over them.
- `hnsw.iterative_scan = strict_order` stays on for every dense transaction.
  Partial indexes remove the post-filter loss; they do not change the
  `ef_search` horizon, which iterative scan is what crosses.

## Alternatives considered

- Keep the mixed index and ADD partial ones — every write lands in two graphs,
  and any path still routed through the mixed index keeps the loss mechanism
  alive; the point is that no such path exists.
- Make `source` required at the public contract — a wire change for one
  caller's convenience; "both sources" is expressible as the merge with the
  same observable contract (best-first, deterministic ties, at most `LIMIT`).
- One `UNION ALL` statement over the two per-source sub-selects — saves one
  round trip on the free-text path only, puts a top-level sort node over the
  merged set, and costs a hand-built query where the per-source builder is the
  shape every other surface shares. A later bundling of many per-owner walks
  into one statement can revisit this on its own evidence.
- Bind the source as a parameter and rely on the planner — a custom plan
  would match the predicate, a generic one would not, and the generic plan is
  what a prepared statement converges to.
- Raise `hnsw.ef_search` instead of iterative scan — a static ceiling
  (bounded at 1000) that cannot track a per-query `LIMIT`, and it addresses
  neither the post-filter loss nor the truncation measured above.

## Consequences

- The EXPLAIN acceptance per source pins the partial index NAME, not merely
  "an index scan": a query walking the other source's graph, or a mixed one,
  is red. Those names are the ones a later per-owner LATERAL bundling will pin
  inside its nested plan.
- A write into `chunks` maintains one HNSW graph, selected by its `source`.
  Building the partial indexes is a full re-insert of every row into its
  source's graph; at the scale this was adopted it completes in seconds and
  runs non-concurrently like the original index, so a rebuild after the table
  has grown belongs to an out-of-band lane rather than a migration.
- The unrestricted read costs two walks and a merge over at most twice the
  limit; only the free-text search surface runs it, and its results are the
  same multiset and order a single global walk would have produced.
- Retrieval quality is unchanged by construction (same candidates, same order)
  and the golden retrieval suite (ADR-0104) holds its baseline without
  re-anchoring; the ranker version does not move.
