# 0023 — RAG domain enhancement: deferred to Phase 3, seam in place

Status: Accepted (2026-06-23)

## Context

Pure chunk-and-embed under-serves HR matching: it blurs skills, certifications,
years of experience, location, and salary that need exact handling.
Best-in-class systems add structured extraction + skill-taxonomy normalization;
CareerBERT (2025, arXiv:2503.02056) beats a standalone transformer on human eval.
But this is heavy, and its value only shows once simpler retrieval (hybrid
ADR-0021, reranking ADR-0022) plateaus.

## Decision

**Defer the full domain layer to Phase 3** (introduce only when matching precision
plateaus past hybrid + reranking). Ship the seam and one usable primitive:

- **Extraction contract** — `StructuredProfile` (skills, certifications,
  yearsOfExperience, location, salaryFloorJpy) and a `StructuredExtractor`
  interface. The Postgres structured columns are filled from what each party
  registers — the candidate's conditions and the employer's job conditions,
  entered in the same structured shape; the one LLM step on the path into
  those columns is structuring a person's own free text once at save time,
  shown back to them. The LLM features that read a job's or a brief's prose
  — the staff-facing fit report with its criteria list, the brief-revision
  proposal — are summaries only their reader sees (canon §4), never sent to
  the other party, and they write nothing into the columns matching reads. No LLM/NER
  pass derives matching criteria from job text. Wiring the extractor into
  ingestion is Phase 3. The job-occupation classifier that wrote
  `provenance: "inferred"` occupations from posting prose is gone (canon §4):
  `classifyJobOccupations` is retired, `occupations:classify_job` is retired,
  and the stored values are folded by the value-retirement migration that
  follows. The occupation-name tidy batch (ADR-0237) reads only the occupation
  names people registered — never a posting's prose or a résumé — so it stays
  inside this rule.
- **Skill taxonomy primitive** — `normalizeSkill` (alias → canonical) and
  `expandSkill` (canonical + related, e.g. python → django/fastapi) over a small
  hand-curated seed table, usable now for query expansion. The seed is a
  placeholder for ingesting **ESCO** or the **Japanese Standard Occupational
  Classification**.

Deferred for Phase 3: full taxonomy ingestion, a **shared embedding space** (job
title / skill / resume in one vector space), and **multi-hop (transitive)
matching via Mastra Graph RAG**.

## Alternatives considered

- **Build the full domain layer now**: large extraction + taxonomy + retraining
  effort before evidence it beats Phase 2 retrieval; premature.
- **No seam**: would force schema and pipeline changes when the trigger fires; the
  contract + a seed primitive make Phase 3 additive.
- **Ship the seed taxonomy as the final taxonomy**: a curated handful can't cover
  the domain — it is explicitly a placeholder for ESCO / the JP classification.

## Consequences

- Skill query expansion is available immediately via a tiny, tested primitive.
- The extraction target schema is fixed, so Phase 3 fills columns rather than
  redefining the contract.
- The heavy pieces (full taxonomy, shared embedding space, Graph RAG) are recorded
  with their trigger, kept out of the MVP.
