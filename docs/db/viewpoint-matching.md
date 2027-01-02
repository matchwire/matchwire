# Matching and search

What was shown to whom and how each side answered, plus the embeddings and vocabularies that search reads. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"suggestion_dismissals" }o--|| "persons" : ""
"jobs" ||--o{ "candidate_job_assessments" : ""
"candidate_job_assessments" }o--|| "persons" : ""
"jobs" ||--o{ "job_fit_reports" : ""
"job_fit_reports" }o--|| "persons" : ""
"candidate_refusals" }o--|| "persons" : ""
"jobs" |o--o{ "match_declines" : ""
"match_declines" }o--o| "persons" : ""
"match_declines" }o--|| "persons" : ""
"match_declines" }o--o| "persons" : ""
"jobs" ||--o{ "match_rankings" : ""
"match_rankings" }o--|| "persons" : ""
"frame_consultation_dismissals" }o--|| "persons" : ""
"candidate_refusal_suggestion_dismissals" }o--|| "persons" : ""
"jobs" ||--o{ "match_cards" : ""
"match_cards" }o--|| "persons" : ""
"jobs" ||--o{ "interest_note_drafts" : ""
"interest_note_drafts" }o--|| "persons" : ""
"jobs" |o..o{ "chunks" : ""
"chunks" }o..o| "persons" : ""
"interests" }o..o| "persons" : ""
"interests" }o..o| "persons" : ""
"jobs" |o..o{ "interests" : ""
"match_outcomes" }o..o| "persons" : ""
"jobs" |o..o{ "match_outcomes" : ""
"agent_activity_events" }o..o| "persons" : ""
"jobs" |o..o{ "agent_activity_events" : ""
"impressions" }o..o| "persons" : ""
"jobs" |o..o{ "impressions" : ""
"impressions" }o..o| "persons" : ""
"occupation_merges" }o..o| "occupations" : ""
"occupation_merges" }o..o| "occupations" : ""
"jobs" {
  organization_id organizations FK
}
"chunks" {
  owner_id jobs_or_persons
}
"persons" {
}
"interests" {
  organization_id organizations FK
  actor_token persons
  person_token persons
  job_id jobs
}
"match_outcomes" {
  organization_id organizations FK
  person_token persons
  job_id jobs
  agreement_id agreements
}
"occupations" {
}
"agent_activity_events" {
  organization_id organizations FK
  person_token persons
  job_id jobs
}
"suggestion_dismissals" {
  person_id persons FK
}
"impressions" {
  organization_id organizations FK
  occurred_at timestamptz PK
  viewer_token persons
  item_ref jobs_or_persons
}
"candidate_job_assessments" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
}
"job_fit_reports" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
}
"candidate_refusals" {
  person_id persons FK
  refused_org_id organizations FK
}
"match_declines" {
  organization_id organizations FK
  person_id persons FK
  job_id jobs FK
  decided_by persons FK
  released_by persons FK
  agreement_id agreements FK
}
"skill_terms" {
  normalized text PK
}
"company_terms" {
  normalized text PK
}
"match_rankings" {
  organization_id organizations FK
  person_id persons FK
  job_id jobs FK
}
"cert_terms" {
  normalized text PK
}
"frame_consultation_dismissals" {
  person_id persons FK
}
"candidate_refusal_suggestion_dismissals" {
  person_id persons FK
  dismissed_org_id organizations FK
}
"match_cards" {
  person_id persons FK
  job_id jobs FK
  organization_id organizations FK
}
"interest_note_drafts" {
  person_id persons FK
  job_id jobs FK
}
"job_skill_terms" {
  normalized text PK
}
"occupation_merges" {
  from_id occupations
  into_id occupations
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.jobs](public.jobs.md) | 10 | A company's job posting — the anchor the employer side hangs off: requisitions, briefs, staff assignments, target pools, assessments, fit reports and interview slots (through the candidacy) all key on it. `posting` holds the canonical advertised contract, snapshotted per edit into `job_versions` — the record an Employment Security Act accurate-representation dispute is settled against. Two orthogonal visibility axes and no status column: `published_at` decides whether the market sees the posting at all (ADR-0082) and `assignee_only` decides which staff do (ADR-0149), while hiring state belongs to the ADR-0066 requisition lifecycle. The organization's private side — the registered conditions matching runs on (`job_conditions`) and the brief its own agent talks from (`job_briefs`) — is physically elsewhere by construction; this row is the published face. Mutable, erasable business data, deliberately NOT capture; erasure posture `no_person_data`. | BASE TABLE |
| [public.chunks](public.chunks.md) | 10 | Per-section embeddings for retrieval. Polymorphic owner: `ownerId` points at a person or a job per `ownerType` (no FK — two possible targets). | BASE TABLE |
| [public.persons](public.persons.md) | 16 | A human. The single owner of PII (name/email/resume). `subjectToken` is the ONLY handle the append-only capture layer may use — deliberately distinct from `id` so erasing the person destroys the token↔person mapping and capture rows become unlinkable pseudonymous events (see `deletePerson`). | BASE TABLE |
| [public.interests](public.interests.md) | 12 | Bidirectional intent, negatives first-class. `kind` values: interested / saved / not_interested / dismissed / withdrawn (seeker-initiated withdrawal) / declined (hirer-initiated decline). | BASE TABLE |
| [public.match_outcomes](public.match_outcomes.md) | 10 | The reciprocal learning label: one row per outcome of an organization × job × pseudonymous person, `kind` e.g. mutual_interest / agreed / hired / withdrawn / declined, with the additive `detail` bag. Three writers — `interests.ts` (`mutual_interest`, once both sides have shown interest on a job), `agreements.ts` (`mutual_interest` on the agreement seat, when the person answers interested to terms independent of any posting) and the candidacy state machine in `candidacies.ts` (via `CANDIDACY_CAPTURE_MAP`) — and six readers: `interests.ts` itself (the existing-row check before it writes), analytics, the employer report, the material-disclosure gate, the RAG learned-train fold and, in EE, the credit ledger, all of which project only the label columns.<br /><br />The two utility columns were dropped together with the eval contract that named them: matchwire's LLM exchanges or adjusts no terms on behalf of the parties (ADR-0046), so there is no outcome to simulate or score (ADR-0064 Consequences). | BASE TABLE |
| [public.occupations](public.occupations.md) | 14 | Record the model with each embedding. Similarity comparisons are meaningful only within one model's vector space. | BASE TABLE |
| [public.agent_activity_events](public.agent_activity_events.md) | 8 | Agent activity event: the candidate-side job scan's pre-funnel activity — `considered` (entered consideration) / `frame_matched` (conditions matched) — feeding the candidate report's funnel head. CAPTURE (ADR-0064): append-only via the shared `forbid_mutation()` trigger (migration 0048), PII-free — the person appears only as an opaque `person_token`, deliberately with no persons FK. The choke point accepts `person_id` and resolves the token before writing. The only writer is `recordAgentActivityEventsIfNew` (`packages/db/src/agent-activity.ts`, ADR-0101-registered); the production writers are two paths — the daily scan (`candidate-agent-scan.ts`) and the job-publish fan-out (`candidate-agent-job-fan.ts`). | BASE TABLE |
| [public.suggestion_dismissals](public.suggestion_dismissals.md) | 6 | Candidate suggestion responses: "No" and "Later" records stop the suggestion engine from re-showing the same ask, and "written" records that the fact was written (the answers' history, read by the decision log). The posture shared with `frame_consultation_dismissals` and `candidate_refusal_suggestion_dismissals`: only the person's answer lands (the suggestions themselves are never persisted — read-time evaluation); a MUTABLE, ERASABLE preference, deliberately NOT capture (no append-only trigger); dying with its person (`person_id` CASCADEs — the `subscriptions` posture, ADR-0068 reasoning). What is this table's own: the key is (person, rule_key, source_ref, kind) with no unique, so rows accumulate — one per answer, a re-answer to the same ask included. Every suggestion is one FACT the person can add, and `source_ref` is that fact's own identifier — the empty section's id or `proficiency:<normalized skill>` — never the assessment's time, posting or chat message, so the reader takes the person's whole history in (dismissed_at, id) order and folds it latest per `source_ref`: `kind='none'` suppresses that fact for good, however many postings record it or companies ask for it again (a NEW fact — another skill, another section — surfaces on its own), `kind='later'` snoozes it for `SUGGESTION_SNOOZE_DAYS` from `dismissed_at`, which is the snooze's origin and has readers here and on the MCP surface. Rows keyed on a shape no live fact spells (a retired rule, an older key grammar) match nothing and stay as dead data. The un-LIMITed read is bound by the number of answers the person has given: the web action's form carries the `ruleKey` and `sourceRef` of the card it was shown, and `dismiss_suggestion` asks the client for the pair `list_candidate_suggestions` returned (shape-validated, not cross-checked against the listing), so growth is bounded by card showings on the web and by the client's dismiss calls on the MCP surface — and a LIMIT would be unsafe, because cutting to the newest N drops an older fact's `none` answer out of the fold and re-surfaces it. Written ONLY by the `candidate-suggestions.ts` choke point (ADR-0101 registry). | BASE TABLE |
| [public.impressions](public.impressions.md) | 14 | Who was shown what, by which ranker. Exposure must be recorded when it happens because it cannot be reconstructed later. | BASE TABLE |
| [public.candidate_job_assessments](public.candidate_job_assessments.md) | 8 | Each assessment records material gaps and unanswered facts for one organization, job and person. No model writes this row. The reader drops unknown keys from older payloads.<br /><br />MUTABLE, ERASABLE work product — never capture: the `interview_slots` posture, one row per pair (a pair-axis UNIQUE), every FK CASCADE, and NO `forbid_mutation` trigger. Materials change ⇒ the row is rebuilt (`onConflictDoUpdate` on the pair, short-circuited by `input_digest`); an audit trail this is not.<br /><br />Writes go ONLY through `packages/db/src/candidate-job-assessments.ts` (ADR-0101 registration). | BASE TABLE |
| [public.job_fit_reports](public.job_fit_reports.md) | 9 | The per-(person × job) criteria judgment report: one verdict per derived criterion with at most one seated profile-sourced evidence sentence each, plus the deterministic fold word (`jobFitReportPayloadSchema`). The payload's verdicts are statements about the STORED (brief version, profile version) pair — the inspection surface's version summary renders exactly that, so live drift stays visible.<br /><br />MUTABLE, ERASABLE work product — never capture: the `candidate_job_assessments` posture, one row per pair with the same UNIQUE shape, every FK CASCADE, NO `forbid_mutation` trigger. Real `person_id` FK (not a token): the evidence is candidate-derived free text and rides the person's erasure. Writes go ONLY through `packages/db/src/job-fit-reports.ts` (ADR-0101 registration). | BASE TABLE |
| [public.candidate_refusals](public.candidate_refusals.md) | 6 | An active refusal bound to a company blocks matching both ways and the candidate's own expression of interest. A name alone blocks nothing until a certain match. Preserve the candidate's words across renames and bind by ID so a rename cannot lift a refusal. Never expose refusals to employers, even through counts. An agent can add one. Only the person can revoke it because that widens exposure. Re-adding creates a new record (ADR-0137). | BASE TABLE |
| [public.match_declines](public.match_declines.md) | 14 | Reasoned employer declines — the org-internal suppression records behind the three reasons for declining (ADR-0137). One row per registration: the reason `kind` (closed 3-kind vocabulary from `@matchwire/schema`), optional free-text `note` (mandatory for `company_unfit` at the choke), the deciding staff person, and — for `timing_not_now` only — the chosen `resume_at` date evaluated at serve time (waiting is DB state, ADR-0080; the timestamp predicate cannot live in the partial unique, which must stay IMMUTABLE). A row suppresses while `released_at IS NULL AND lapsed_at IS NULL`: an explicit release stamps `released_at`/`released_by`, a write-time projection change stamps `lapsed_at`/`lapse_cause` (`requirements_unmet` only), and a later decline is a NEW row after the choke releases the old one (supersede). MUTABLE, ERASABLE, org-owned — never capture (`candidacy_transitions` is append-only, FK-less and free-text-averse by design; a suppression needs a releasable row). The reason NEVER crosses to the candidate side: no candidate-facing wire field, no MCP contract, no notification (ADR-0084 extended). Written ONLY by the `match-declines.ts` choke module. | BASE TABLE |
| [public.skill_terms](public.skill_terms.md) | 3 | Harvested skill-term aggregate (ADR-0155): every distinct normalized skill name seen on candidate profiles, with how many persons currently state it. Global collector data — deliberately NO person/organization columns (the table stores the term and its census, never who typed it), no curation, no auto-promotion; the typeahead exposes a row only at `person_count >= TERM_SUGGESTION_MIN_PERSON_COUNT`. `display` keeps the FIRST observed verbatim spelling; `person_count` is a containment census over `persons_skill_names_idx`, recounted inside every write that adds the name to a profile or removes it, an erasure included. A name nobody states has no row. Writes go through the ONE choke point `recountPersonTerms` (`term-aggregates.ts`, choke-write registered). | BASE TABLE |
| [public.company_terms](public.company_terms.md) | 3 | Harvested company-name aggregate (ADR-0155): the `skill_terms` pattern over `work[].name` — same structure, same k-threshold, same fold (`mw_normalize_skill_term` by reference), censused against `persons_company_names_idx`. Writes go through the ONE choke point `recountPersonTerms` (`term-aggregates.ts`, choke-write registered). | BASE TABLE |
| [public.match_rankings](public.match_rankings.md) | 16 | Precomputed match rankings (ADR-0072): the stored FORWARD ranking of one source — a person's top jobs (`person_to_job`) or a job's top persons (`job_to_person`) — exactly as the reciprocal content-RRF engine computed it, so serving reads a standing instead of retrieving. Derived MATERIAL, never a cache and never capture (ADR-0018's cache boundary): every shown row still goes through `recordImpressions`, and this table substitutes for no impression. One row per (direction, person, job); `direction` names whose ranking the row belongs to, so the SAME pair can hold one row per side. Writes go ONLY through `packages/db/src/match-rankings.ts`, as a whole-source replace inside one transaction (ADR-0101 registration).<br /><br />MUTABLE, ERASABLE work product — the `job_fit_reports` posture: every FK CASCADE, NO `forbid_mutation` trigger. Real `person_id` FK (not a token): the stored `sections` carry resume-derived snippets on the job→person side, so the rows ride the person's erasure. | BASE TABLE |
| [public.cert_terms](public.cert_terms.md) | 3 | Harvested certificate-name aggregate (ADR-0155): the `skill_terms` pattern over `certificates[].name` — same structure, same k-threshold, same fold (`mw_normalize_skill_term` by reference), censused against `persons_certificate_names_idx`. Writes go through the ONE choke point `recountPersonTerms` (`term-aggregates.ts`, choke-write registered). | BASE TABLE |
| [public.frame_consultation_dismissals](public.frame_consultation_dismissals.md) | 4 | Frame-consultation responses: the person's answer to ONE frame consultation card — "this axis of your search frame is hiding nearby jobs". The posture shared with `suggestion_dismissals` and `candidate_refusal_suggestion_dismissals`: only the person's answer lands (the card itself is read-time derived and never persisted); a MUTABLE, ERASABLE preference, deliberately NOT capture (no append-only trigger); dying with its person (`person_id` CASCADEs). What is this table's own: the key is (person, axis) with no unique, so rows accumulate — one per answer, and taking either exit of the card writes this same row, so an answered card never re-asks the next morning. The reader is not a latest-per-key fold but a cooldown predicate: an axis is in cooldown while ANY of its rows has `dismissed_at` younger than `FRAME_CONSULTATION_COOLDOWN_DAYS` at the clock, so the period cuts what the read returns; past the cooldown the card re-derives only while the threshold still holds. `dismissed_at` is the cooldown's origin and has that one reader. Rows are bounded like the sibling's — a card is answered only while shown. Written ONLY by the `frame-consultation.ts` choke point (ADR-0101 registry). | BASE TABLE |
| [public.candidate_refusal_suggestion_dismissals](public.candidate_refusal_suggestion_dismissals.md) | 4 | The person's rejection of a suggested company (ADR-0203 decision 3's less-than-certain remainder): the (person, organization) pair the person declined to bind a name-only refusal row to. The posture shared with `suggestion_dismissals` and `frame_consultation_dismissals`: only the person's answer lands (the suggestions themselves are derived at read time from the person's name-only rows — near registrations, same core with the legal form free to differ, or a lexical containment — and never stored); a MUTABLE, ERASABLE preference, deliberately NOT capture (no append-only trigger); dying with its person (`person_id` CASCADEs). What is this table's own: the key is the PAIR (person, dismissed_org_id) under a unique index, so there is ONE row per pair and the dismiss verb is idempotent (ON CONFLICT DO NOTHING) — keyed on the pair rather than the refusal row because the rejection of that company outlives a revoked-and-re-added row, a second spelling, and a rename. The reader is the pair's existence, never a fold or a period: consulted at two moments — the suggestion derivation skips the org, and the late certain match leaves a row name-only rather than bind the pair the person declined; the person's OWN add (a pick, a typed name's unique certain match) never consults it, and neither does the explicit confirmation. `dismissed_at` is an audit stamp with no reader: under the pair unique it is the time of the first rejection and a re-answer never advances it; the writer leaves it to the database clock unless a test injects `now` (the siblings default to the JS clock because their readers compare against the same JS `now`; with no reader here, the column sits on the database clock). The column is `dismissed_org_id`, never `organization_id`: a person-owned table carries no organization axis (the tenancy ruling). Written ONLY by the `candidate-refusals.ts` choke module (ADR-0137 registry). | BASE TABLE |
| [public.match_cards](public.match_cards.md) | 12 | Both parties read the same drawn pair. Record the answer on that row so a decision on one side reaches the other. Leave unanswered cards eligible for the daily release (ADR-0235). Each draw derives the reserve from the `frame_matched` ledger and stored ranking. Never persist the reserve. Record exposure separately in `impressions` when drawing the card (ADR-0072). | BASE TABLE |
| [public.interest_note_drafts](public.interest_note_drafts.md) | 5 | matchwire's draft of the person's note to a company for a job the person FOUND THEMSELVES (ADR-0235 §4) — one row per (person, job), overwritten each time the person asks for a draft on the job page while no match card of the pair stands. A job that reached the person as a match keeps its draft on the card (`match_cards.draft`); a row here never makes a card, so the company never reads the person as a match because of it. MUTABLE, ERASABLE content, deliberately NOT capture (the `conversation_reply_drafts` posture): it dies with its owner and with its job, and nothing else deletes it — sending or withdrawing an interest, or a card arriving later, leaves the row where it is. Only its owner reads it (the job page's box and the candidate MCP read `get_interest_note_draft`); no company read ever joins this table. Person-owned: no organization column. Written ONLY by `setInterestNoteDraft` (`interest-note-drafts.ts`, ADR-0101). | BASE TABLE |
| [public.job_skill_terms](public.job_skill_terms.md) | 3 | Public-job skill vocabulary (ADR-0242): every distinct normalized skill name that a PUBLISHED posting (`jobs.published_at IS NOT NULL`, whether or not the job still recruits) lists in `skills` or `skillRequirements[].name`, with how many published postings list it now. The `skill_terms` shape over the job side — same fold (`mw_normalize_skill_term` by reference), no person/organization columns by structure — but NO k-threshold: public postings are public information, so one posting's term is already a candidate. `display` keeps the FIRST observed verbatim spelling; `job_count` is a containment census over `jobs_skill_names_idx`, recounted under the vocabulary's one advisory lock inside the publish, unpublish and published-save transactions (`recountJobSkillTerms`, one statement for every name the posting listed) and rebuilt from a full jobs walk under the same lock (`rebuildJobSkillTerms`) — both in `term-aggregates.ts`, choke-write registered. A term no published posting lists anymore is DELETED. The table holds every word the search band may offer, and the two reads leave out a word that only jobs on hold, filled or closed list. | BASE TABLE |
| [public.occupation_merges](public.occupation_merges.md) | 9 | The near-duplicate merge's ledger (ADR-0237 Decision 5): one row per fold the nightly judgement performed — which user-added row (`from_id`) folded into which older one (`into_id`), at what cosine similarity under which embedder, how many persons' desired occupations and postings' occupations were repointed, and the four display names the folded row had (`from_names`) — the minimum a maintainer needs to recreate the row and repoint the references back by hand; nobody approves a fold and nothing undoes one automatically. No foreign keys on purpose: `from_id` names a row the same transaction deleted, and `into_id` may later leave through the sweep or another fold — the ledger must still read then. No secondary index: the readers are a maintainer's ad hoc SQL over a table that grows by a few rows a night. Global collector data (no organization, no person); written only by `mergeOccupationPair` in `occupations.ts` (choke-write registered). | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
