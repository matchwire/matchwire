# Search index and vocabulary

## Description

Retrieval-side state: per-section embeddings and the shared vocabularies that typeaheads and normalization read.  


## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.chunks](public.chunks.md) | 10 | Per-section embeddings for retrieval. Polymorphic owner: `ownerId` points at a person or a job per `ownerType` (no FK — two possible targets). | BASE TABLE |
| [public.occupations](public.occupations.md) | 14 | Record the model with each embedding. Similarity comparisons are meaningful only within one model's vector space. | BASE TABLE |
| [public.skill_terms](public.skill_terms.md) | 3 | Harvested skill-term aggregate (ADR-0155): every distinct normalized skill name seen on candidate profiles, with how many persons currently state it. Global collector data — deliberately NO person/organization columns (the table stores the term and its census, never who typed it), no curation, no auto-promotion; the typeahead exposes a row only at `person_count >= TERM_SUGGESTION_MIN_PERSON_COUNT`. `display` keeps the FIRST observed verbatim spelling; `person_count` is a containment census over `persons_skill_names_idx`, recounted inside every write that adds the name to a profile or removes it, an erasure included. A name nobody states has no row. Writes go through the ONE choke point `recountPersonTerms` (`term-aggregates.ts`, choke-write registered). | BASE TABLE |
| [public.company_terms](public.company_terms.md) | 3 | Harvested company-name aggregate (ADR-0155): the `skill_terms` pattern over `work[].name` — same structure, same k-threshold, same fold (`mw_normalize_skill_term` by reference), censused against `persons_company_names_idx`. Writes go through the ONE choke point `recountPersonTerms` (`term-aggregates.ts`, choke-write registered). | BASE TABLE |
| [public.match_rankings](public.match_rankings.md) | 16 | Precomputed match rankings (ADR-0072): the stored FORWARD ranking of one source — a person's top jobs (`person_to_job`) or a job's top persons (`job_to_person`) — exactly as the reciprocal content-RRF engine computed it, so serving reads a standing instead of retrieving. Derived MATERIAL, never a cache and never capture (ADR-0018's cache boundary): every shown row still goes through `recordImpressions`, and this table substitutes for no impression. One row per (direction, person, job); `direction` names whose ranking the row belongs to, so the SAME pair can hold one row per side. Writes go ONLY through `packages/db/src/match-rankings.ts`, as a whole-source replace inside one transaction (ADR-0101 registration).<br /><br />MUTABLE, ERASABLE work product — the `job_fit_reports` posture: every FK CASCADE, NO `forbid_mutation` trigger. Real `person_id` FK (not a token): the stored `sections` carry resume-derived snippets on the job→person side, so the rows ride the person's erasure. | BASE TABLE |
| [public.cert_terms](public.cert_terms.md) | 3 | Harvested certificate-name aggregate (ADR-0155): the `skill_terms` pattern over `certificates[].name` — same structure, same k-threshold, same fold (`mw_normalize_skill_term` by reference), censused against `persons_certificate_names_idx`. Writes go through the ONE choke point `recountPersonTerms` (`term-aggregates.ts`, choke-write registered). | BASE TABLE |
| [public.job_skill_terms](public.job_skill_terms.md) | 3 | Public-job skill vocabulary (ADR-0242): every distinct normalized skill name that a PUBLISHED posting (`jobs.published_at IS NOT NULL`, whether or not the job still recruits) lists in `skills` or `skillRequirements[].name`, with how many published postings list it now. The `skill_terms` shape over the job side — same fold (`mw_normalize_skill_term` by reference), no person/organization columns by structure — but NO k-threshold: public postings are public information, so one posting's term is already a candidate. `display` keeps the FIRST observed verbatim spelling; `job_count` is a containment census over `jobs_skill_names_idx`, recounted under the vocabulary's one advisory lock inside the publish, unpublish and published-save transactions (`recountJobSkillTerms`, one statement for every name the posting listed) and rebuilt from a full jobs walk under the same lock (`rebuildJobSkillTerms`) — both in `term-aggregates.ts`, choke-write registered. A term no published posting lists anymore is DELETED. The table holds every word the search band may offer, and the two reads leave out a word that only jobs on hold, filled or closed list. | BASE TABLE |
| [public.occupation_merges](public.occupation_merges.md) | 9 | The near-duplicate merge's ledger (ADR-0237 Decision 5): one row per fold the nightly judgement performed — which user-added row (`from_id`) folded into which older one (`into_id`), at what cosine similarity under which embedder, how many persons' desired occupations and postings' occupations were repointed, and the four display names the folded row had (`from_names`) — the minimum a maintainer needs to recreate the row and repoint the references back by hand; nobody approves a fold and nothing undoes one automatically. No foreign keys on purpose: `from_id` names a row the same transaction deleted, and `into_id` may later leave through the sweep or another fold — the ledger must still read then. No secondary index: the readers are a maintainer's ad hoc SQL over a table that grows by a few rows a night. Global collector data (no organization, no person); written only by `mergeOccupationPair` in `occupations.ts` (choke-write registered). | BASE TABLE |

## Relations

```mermaid
erDiagram


"public.chunks" {
  uuid id
  text owner_type
  uuid owner_id
  text source
  text section
  text text
  vector_1536_ embedding
  timestamp_with_time_zone created_at
  text embedding_model
  integer embedding_dims
}
"public.occupations" {
  text esco_uri
  timestamp_with_time_zone created_at
  uuid id
  text name_en
  text name_ja
  text name_zh_hans
  text name_zh_hant
  text description
  text__ alt_labels
  vector_1536_ embedding
  text embedding_model
  integer embedding_dims
  timestamp_with_time_zone normalized_at
  boolean not_an_occupation
}
"public.skill_terms" {
  text normalized
  text display
  integer person_count
}
"public.company_terms" {
  text normalized
  text display
  integer person_count
}
"public.match_rankings" {
  uuid id
  text direction
  uuid organization_id
  uuid person_id
  uuid job_id
  integer rank
  real forward_score
  real fused_score
  integer ranking_count
  jsonb retrievers
  jsonb sections
  integer profile_version
  integer job_version
  text ranker_version
  timestamp_with_time_zone computed_at
  timestamp_with_time_zone created_at
}
"public.cert_terms" {
  text normalized
  text display
  integer person_count
}
"public.job_skill_terms" {
  text normalized
  text display
  integer job_count
}
"public.occupation_merges" {
  uuid id
  uuid from_id
  uuid into_id
  double_precision similarity
  text embedding_model
  jsonb from_names
  integer persons
  integer jobs
  timestamp_with_time_zone merged_at
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
