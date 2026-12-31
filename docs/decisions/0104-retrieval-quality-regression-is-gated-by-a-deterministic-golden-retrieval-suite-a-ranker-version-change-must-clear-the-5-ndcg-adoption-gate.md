# 0104 — Retrieval-quality regression is gated by a deterministic golden retrieval suite; a ranker-version change must clear the +5% NDCG adoption gate

Status: Accepted (2026-07-10)

## Context

The IR metrics (ADR-0017: `evaluateRanking` / `aggregateMetrics`) and the +5%
NDCG adoption comparator (ADR-0021: `compareNdcg`) existed as pure functions
with unit tests but had no consumer outside their own tests: nothing measured
the shipped match engine (`matchJobsForPerson` / `matchPersonsForJob`,
ADR-0072), so a change to chunking, BM25, RRF constants, or ranker composition
could silently degrade retrieval quality on every PR. The match path is also
capability-gated (ADR-0103): hybrid dense+BM25 where pg_search exists,
dense-only otherwise — BOTH are sanctioned production behaviors, so both need
regression cover. A live-model eval cannot be the PR gate: paid, keyed,
non-deterministic (ADR-0019 puts the live tier on nightly).

## Decision

Retrieval quality is gated on every PR by a **deterministic golden retrieval
suite** in `@matchwire/rag` (`golden-retrieval.integration.test.ts`, in the CI
`db-int` lane):

- A **committed golden dataset** (`src/testing/golden-retrieval/`): a corpus of
  canonical candidate profiles / job postings plus golden cases naming the
  relevant counterparts per query — strict-Zod parsed on import with
  referential-integrity checks (fail-loud, the `@matchwire/evals` dataset
  posture). The corpus seeds through the REAL reindex pipeline and each case
  runs through the REAL match engine — never a synthetic shortcut — so
  chunking/retrieval/fusion changes all land in the measured path.
- A **shared deterministic embedding** (`deterministicEmbedding`: hashed
  bag-of-words, CJK character bigrams, L2-normalized) giving graded cosine
  similarity without a model or key. Consequence: the gate measures the
  RANKING MACHINERY, not embedding-model quality — swapping the real embedding
  model is explicitly outside its detection range (nightly real-embedding
  evaluation is a separate follow-up).
- A **committed per-mode baseline ledger** (`baseline.json`: per-case IR
  metrics for the hybrid AND dense-only ranker versions) judged by the pure
  gate `assessGoldenRegression`:
  - same ranker version → fail on aggregate NDCG or hit-rate dropping more
    than 0.02 (absolute) below baseline; improvements never fail (re-anchoring
    upward is an optional ratchet);
  - **different ranker version → ADR-0021's +5% relative NDCG adoption gate**
    via `compareNdcg`: a PR that bumps `MATCH_RANKER_VERSION` (including the
    ADR-0103 hybrid-promotion decision and changes to score combination or reranking)
    must demonstrate the gain on the golden dataset or re-anchor the baseline
    with explicit justification — the baseline diff is the reviewed ledger.
- Regeneration is a dedicated command (`pnpm --filter @matchwire/rag
golden:update`) running the exact code path the gate runs; the gate itself
  never writes files.

This is the concrete CI gate for ADR-0017's IR metrics. The mechanism is a
deterministic Vitest integration test: Promptfoo adds nothing to a keyless
real-DB test and would push detection to the live nightly tier.

## Alternatives considered

- **Promptfoo wrapper** — Promptfoo is the LLM eval
  harness; this gate needs a database and no LLM. Wrapping would add a harness
  layer without adding signal and move failure detection after merge.
- **Real embedding model in CI** — paid, non-deterministic, key management on
  every PR; embedding-model quality belongs to an opt-in nightly tier.
- **Absolute metric floors instead of a baseline ledger** — an absolute
  "NDCG ≥ x" floor is arbitrary at birth: too loose passes regressions, too
  tight fights the fixture. Baseline comparison asks the answerable question —
  did this PR make ranking worse than it was?
- **Placing the suite in `@matchwire/evals`** — evals has no `@matchwire/rag`
  dependency and no DB harness; the suite is the rag package's own
  integration concern (ADR-0019's deterministic tier, a separate dataset from
  the prompt-lane golden datasets in `@matchwire/evals`).

## Consequences

- Chunking, BM25 query shape, RRF constants, and ranker composition changes
  are measured on every PR, in both capability modes; a quality drop beyond
  tolerance blocks the merge with a per-case metric diff to reason about.
- ADR-0021's +5% adoption bar is mechanically enforced at the one place a
  ranker changes identity (`MATCH_RANKER_VERSION`), instead of relying on
  discipline.
- The golden corpus is a curated fixture: keeping it honest (graded relevance,
  JA/EN mix, deterministic margins) is a maintenance duty; baseline
  re-anchoring must stay a deliberate, justified diff — rubber-stamping it
  would hollow the gate out.
- Honesty about headroom: a ledger saturated at the metric ceiling (every
  relevant doc already top-ranked) maximizes the regression gate's
  sensitivity but leaves the +5% adoption gate no room to pass — on such a
  ledger a ranker-version change is in practice always an explicit,
  justified re-anchor. Giving the adoption gate a passable path means adding
  harder cases (more distractors, relevant sets that don't trivially
  top-rank) as part of the same curation duty.
- Embedding-model quality drift is explicitly NOT detected here; it needs the
  separate real-embedding nightly evaluation. That lane exists: the
  `retrieval-live` job in `eval.yml` scores the same golden cases through the
  same match engine with the real `embedTexts` injected at
  `seedGoldenCorpus`'s embedder seam (`pnpm --filter @matchwire/rag
golden:live`) — record-only on an independent ledger
  (`golden-live-results.json` artifact + Langfuse timeline), never judged
  against this ADR's committed baseline.

## Measurement addendum (2026-07-25)

The suite gained its ja-lexical slice: 8 `golden-ja-*` cases (exact-match
kanji company name / certification name / ja skill wording, plus sparse
profiles and cross-boundary distractor docs; corpus 13 persons + 14 jobs, 24
cases). The first adoption-gate consumer ran on it: default vs ICU vs
Lindera('japanese') BM25 index tokenizers scored identical NDCG in all modes
(+0% — gate not passed, tokenizer stays default; see
the on-demand
`pnpm --filter @matchwire/rag golden:tokenizers` harness). Two honesty notes
from that exercise: (a) the distractors that were meant to un-saturate the
default arm cannot fire on this suite — `@@@` phrase semantics keep
chunk-length ja queries from matching anything but exact substrings — so the
ledger legitimately sits at the ceiling in both modes, maximizing regression
sensitivity while leaving the adoption gate to explicit re-anchors; (b) the
en↔ja cross-language pairs are the thin-margin spots under the deterministic
embedding — corpus curation must keep their shared Latin tokens strong (the
`p-frontend-react` title coupling was reinforced for exactly this reason).
