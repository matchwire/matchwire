# 0103 — pg_search is an optional accelerator: the match path capability-gates its BM25 leg and falls back to vector-only

Status: Accepted (2026-07-10, revised 2026-07-20)

## Context

The matching engine (ADR-0072) baked a BM25 leg into its retrieve stage, which
made ParadeDB's `pg_search` extension plus the `chunks_bm25_idx` index a hard
runtime dependency of the MCP match/recommend tools and the EE edition's
`/v1/matches` mirror — yet no
deploy path provides them: Railway environments run a plain pgvector image
(ADR-0088), managed production is Neon (ADR-0029), which does not offer
`pg_search`, and the BM25 DDL (`packages/db/paradedb/`) is deliberately outside
the drizzle migration chain because `USING bm25` fails on non-ParadeDB
Postgres. ADR-0021 had already ruled hybrid opt-in until it clears the +5%
NDCG gate, so the hard dependency was drift, not a decision — and every
BM25-assuming change deepened a one-way door: formalizing the dependency would
constrain hosting choices for us and for every self-hoster (ADR-0036's
same-artifacts-for-everyone premise).

## Decision

**pg_search is an optional accelerator, never a hard dependency of any deploy
path.**

- The match engine determines the BM25 capability (`pg_search` extension
  installed AND the BM25 index present) with ONE catalog probe per process,
  memoized (`hasBm25Capability`, `@matchwire/rag`) — probe-first, never
  try/catch around a `@@@` statement (a failed statement aborts the
  surrounding transaction, and error-driven mode selection masks real
  outages). A probe failure propagates: a database that cannot answer catalog
  queries is down, and the engine never guesses a mode.
- With the capability, the retrieve is hybrid (dense + BM25) exactly as
  ADR-0072 describes, stamped `MATCH_RANKER_VERSION`; without it, the
  retrieve is dense-only, stamped the distinct
  `MATCH_RANKER_VERSION_DENSE` — per ADR-0072's rule that any
  ranking-behavior difference stays distinguishable on the impressions log.
  The match explanation reports the retrievers that actually ran. Dense-only
  is ADR-0021's sanctioned default quality bar, NOT a degradation — no
  `matchDegradation` reason, no error.
- Cache invalidation is a process restart: enabling BM25 is a deliberate
  operator action (apply the `packages/db/paradedb/` SQL, then restart), and
  the paradedb README documents it. No env override exists; the distinct
  ranker version on impressions is the observability surface.
- The paradedb SQL stays outside the migration chain by design, and promoting
  hybrid to a required default anywhere remains gated on ADR-0021's +5% NDCG
  criterion. Adoption precondition: the dormant free-search lane
  (`hybridSearch` / `bm25Search`, zero production callers) still calls
  `getDb()` at its own boundary — before that lane can be adopted (i.e.
  before it clears the NDCG gate into production), it MUST be converted to
  `(db, context)` injection so every read runs through the choke-point seam.

## Alternatives considered

- **Fold the BM25 DDL into the migration chain and declare pg_search
  required** — contradicts ADR-0088 by forcing the ParadeDB image onto Railway,
  forecloses Neon entirely (ADR-0029), constrains every self-hoster's
  database choice (ADR-0036), and promotes to "required" a ranking mode that
  never cleared ADR-0021's own adoption gate.
- **try/catch around the `@@@` leg** — transaction-abort semantics force
  savepoints around every BM25 query, and error-driven fallback hides genuine
  failures behind a silent mode switch.
- **A lexeme/tsvector fallback lane** — ADR-0021 already rejected tsvector
  (Japanese tokenization); a third, never-evaluated quality tier helps
  nobody.
- **Docs-only ("apply the SQL manually or matching breaks")** — leaves
  matching broken on every pgvector-only database and keeps the one-way-door
  drift this decision closes.

## Consequences

- Matching works on any pgvector-capable Postgres; ParadeDB-capable hosting
  upgrades ranking to hybrid by applying one SQL file and restarting —
  hosting choice stays free for us and for self-hosters.
- Two ranker versions coexist on the impressions log; analyses that segment
  by ranking behavior must group by `ranker_version`, which is exactly what
  ADR-0072 reserved it for.
- The test harness keeps hybrid as the default tested mode; the fallback has
  dedicated integration coverage on a database with the extension and index
  dropped.
- An environment that expects hybrid but silently lacks the capability shows
  up only in its logged `ranker_version`; if that ever proves too quiet, a
  fail-fast operator override remains an option.

## Measurement addendum (2026-07-25)

The Japanese-tokenizer question this ADR left open ("has the accelerator's
Japanese lexical quality ever been measured?") is now answered: ICU and
Lindera('japanese') index arms were measured against the shipped
`unicode_words` default on the golden retrieval suite (ja-lexical cases
included) and scored IDENTICAL NDCG in every mode — BM25-standalone, hybrid,
vector-only — i.e. +0% against ADR-0021's +5% adoption gate. Root cause:
`@@@` string queries turn each whitespace-separated CJK run into a phrase
query, so unsegmented Japanese sentences only ever match exact substrings
regardless of index tokenizer. The tokenizer stays default; the finding that
would reopen the decision is a QUERY-SHAPE change (such as per-token OR in free text
search), not a tokenizer swap. Run `pnpm --filter @matchwire/rag golden:tokenizers` to reproduce the comparison.
