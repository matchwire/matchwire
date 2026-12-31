# @matchwire/rag

[Packages](../README.md) · [DB](../db/README.md) · [Background jobs](../jobs/README.md)

Indexing and retrieval over registered profiles and job postings: section-aware
chunking, embeddings, pgvector search, optional BM25 retrieval, and matching
calculations. Eligibility and disclosure remain shared domain rules, not model
judgments.

## Follow the data

1. Domain writes enqueue profile/job reindexing in the same database transaction.
2. The worker runs `reindexPerson` / `reindexJob` to chunk and embed the source.
3. Candidate job search and job-scoped matching read the index with the caller's
   eligibility and visibility context.
4. Match recomputation maintains stored rankings; serving records exposure through
   the designated operations.

| Source                                                                           | Responsibility                       |
| -------------------------------------------------------------------------------- | ------------------------------------ |
| [src/chunk.ts](src/chunk.ts), [src/reindex.ts](src/reindex.ts)                   | Source chunking and index writes     |
| [src/embed.ts](src/embed.ts)                                                     | Embedding provider and dimensions    |
| [src/job-search.ts](src/job-search.ts), [src/search.ts](src/search.ts)           | Viewer-aware retrieval entry points  |
| [src/match.ts](src/match.ts), [src/match-precompute.ts](src/match-precompute.ts) | Matching and recomputation           |
| [src/hybrid.ts](src/hybrid.ts), [src/rrf.ts](src/rrf.ts)                         | Dense/BM25 retrieval and fusion      |
| [src/eval.ts](src/eval.ts)                                                       | Retrieval-quality metrics            |
| [src/scripts/embed-occupations.ts](src/scripts/embed-occupations.ts)             | Occupation embedding seed / catch-up |

Default embeddings require `OPENAI_API_KEY`; `EMBEDDING_MODEL` overrides the
model. `embeddingConfigured` in [src/embed.ts](src/embed.ts) is the one home of
the "does this deployment have an embedding provider" judgement (an unset key
and the empty string are both "no"), and `embedTexts` refuses a keyless
deployment with `EmbeddingUnavailableError` before any network send, so the
callers that degrade (occupation search, the search lanes) do so without a
round trip; the index task still fails and retries as before. A failed index
task or free-word search names its cause as one word in the error message —
`re-index embedding unavailable (provider_401_invalid_api_key)` — from the
closed vocabulary of `embeddingFailureCause`, and never the provider's
wording, the text that was sent or a URL. Nothing writes the message of a
failed search anywhere, so `embedTexts` writes the word itself: a call that
was handed a signal and fails writes one line to the log of its process,
`query_embedding_failed { cause: 'timeout' }`, which holds the word and
nothing else of the failure. Only a search hands a signal, so the background
embedding writes no such line; its queue records the cause. A search waits
eight seconds on the provider for its query's embedding and then fails with
the cause `timeout`; the background embedding (indexing, a rebuild) has no
such limit.
The worker must
be running and indexing must finish before an empty match list has domain
meaning. Optional BM25 needs the
[ParadeDB index](../db/paradedb/README.md).

Every embedded row records the model that produced it. Changing
`EMBEDDING_MODEL` is a planned rebuild, not a config flip: deploy the new
value, read the stale counts with `pnpm --filter @matchwire/jobs queue-status`,
enqueue the one-off rebuild with
`pnpm --filter @matchwire/jobs run-task -- rag:reembed_all --payload '{"scope":"stale"}'`,
and read `queue-status` again until it says `stale occupations=0 chunks=0`.
Until then, rows the previous model made are outside every distance read.
A deployment that ran with a non-default `EMBEDDING_MODEL` before the record
existed corrects it once with `{"scope":"all"}`. Either scope also indexes every
person and published job with no `chunks` row at all, so after an embedding
outage (a revoked key, a provider down past the re-index retries) the same
`{"scope":"stale"}` run, once the provider is back, brings in everyone written
while it was down; a person whose resume makes no chunk passes without an
embedding call. The stale counts never see an owner with no row, so for that
case read the task's own log line: `ownersFailed=0` is done, and any other
count (the warning names them) means enqueue the same command again.

### Rebuild after a change to search text

Job search indexes each exact skill name once, starting with the flat list
and then taking required and preferred names in posting order. Job and
profile chunks keep Unicode code points intact. A stale count of zero
cannot tell you whether older rows lack a skill or contain a split character.

To repair those rows, wait until every worker runs the new code and no
rebuild is pending or running. The following command incurs embedding
costs for all published jobs, profiles and occupations. The worker uses
current postings, removes leftover chunks for drafts and queues match
recomputation.

```bash
pnpm --filter @matchwire/jobs run-task -- rag:reembed_all --payload '{"scope":"all"}'
```

Check the completed task's log for `scope=all`, `ownersFailed=0` and
`after=occ:0/chunks:0`. Investigate failures before retrying because
each full rebuild pays for all the embeddings again.

### Retrieval

TEI adapters exist in [src/tei.ts](src/tei.ts). Setting `TEI_URL` alone does not
replace the default embedding path: a caller must select the adapter.

Respect the [canon](../../docs/product-canon.md): companies do not have a
general candidate-search surface. Do not expose a low-level retrieval primitive
as a shortcut around viewer-scoped operations or impression recording. Never
cache complete search/match result sets.

## Commands that a person runs

No schedule and no other command runs these three. All of them need a built
`@matchwire/db`. The first two only read the database in `DATABASE_URL`. Give
`--out` and `--policy` an absolute path, because a relative one starts at
`packages/rag`.

- `pnpm --filter @matchwire/rag match:train -- --out <file>`: run it when you
  want to try match weights learned from what people did with the matches they
  saw. It reads the last 90 days and writes the weights as JSON. Read the event
  count and the `holdout` line first: with no events every weight is 0. To serve
  the weights, set `MW_MATCH_LEARNED_ARTIFACT` to the file and restart the
  processes that serve matches
  ([ADR-0129](../../docs/decisions/0129-matching-defaults-to-reciprocal-two-sided-combination-ranker-versions-compose-base-plus-stage-suffixes-and-serving-time-features-exclude-behavioral-signals.md)).
- `pnpm --filter @matchwire/rag match:fairness-audit -- --out <file>`: run it
  when you want to know whether a few people or jobs take most of the places in
  match lists, for example before and after a ranking change. It reads the last
  30 days and writes totals, never a person. Add `--policy <file>` to compare
  with a target distribution
  ([ADR-0107](../../docs/decisions/0107-the-default-matching-fairness-definition-is-qualified-pool-equal-opportunity-of-exposure-measured-behind-the-rerank-seam.md)).
- `pnpm --filter @matchwire/rag golden:scores`: run it when
  `MATCH_RANKER_VERSION` changes. It needs the local database (`just up`), uses
  throwaway databases and prints the scores. If
  `T_MID` and `T_HIGH` on the `rule` line of the hybrid table differ from
  `MATCH_SCORE_BAND_THRESHOLDS` in
  [match-score-band.ts](../schema/src/match-score-band.ts), change the constants
  and the table in its comment.

## Validate

```bash
pnpm turbo run build --filter=@matchwire/rag
pnpm --filter @matchwire/rag test
pnpm --filter @matchwire/rag typecheck
pnpm --filter @matchwire/rag mutate
```

`mutate` runs Stryker over this package's pure modules listed in
`stryker.config.json`, locally and in the shared PR mutation job, which measures
this package only when the PR diff reaches it — a file its sandbox copies, a
workspace or external dependency, or the shared Vitest floor, as decided by
`scripts/mutation-affected.mjs` and turbo's dependency graph — in a
repository-root sandbox that includes
the shared Vitest configuration and only this package's tests and mutation
targets. Before Stryker starts, the script stops and names the rebuild when a
workspace dependency's `dist` is missing or older than its `src`, since the
tests read it. HTML and JSON reports stay in `packages/rag/reports/mutation/`; CI
retains successful and failed measurements for seven days
([ADR-0045](../../docs/decisions/0045-testing-ai-generated-code.md)).

The integration lane needs ParadeDB and current dependency builds. Follow
[the DB prerequisites](../db/README.md#integration-test-preconditions).
