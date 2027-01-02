# Overview

The tables that carry a hire between a company and a person, from a job to an evaluated interview. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction TB
"organizations" ||--o{ "jobs" : ""
"organizations" ||--o{ "threads" : ""
"organizations" ||--o{ "candidacies" : ""
"candidacies" }o--|| "persons" : ""
"requisitions" ||--o{ "candidacies" : ""
"organizations" ||--o{ "requisitions" : ""
"jobs" |o--o{ "requisitions" : ""
"agreements" |o--o{ "requisitions" : ""
"organizations" ||--o{ "interview_slots" : ""
"interview_slots" }o--o| "persons" : ""
"interview_slots" }o--o| "persons" : ""
"candidacies" ||--o{ "interview_slots" : ""
"organizations" ||--o{ "evaluation_requests" : ""
"jobs" |o--o{ "evaluation_requests" : ""
"evaluation_requests" }o--|| "persons" : ""
"evaluation_requests" }o--o| "persons" : ""
"interview_slots" |o--o{ "evaluation_requests" : ""
"agreements" |o--o{ "evaluation_requests" : ""
"organizations" ||--o{ "agreements" : ""
"agreements" }o--o| "persons" : ""
"agreements" }o--o| "persons" : ""
"threads" |o--o{ "agreements" : ""
"organizations" ||--o{ "match_cards" : ""
"jobs" ||--o{ "match_cards" : ""
"match_cards" }o--|| "persons" : ""
"organizations" {
  first_publication_job_id jobs
}
"jobs" {
  organization_id organizations FK
}
"persons" {
}
"threads" {
  organization_id organizations FK
  subject_ref by_subject_kind
}
"candidacies" {
  organization_id organizations FK
  requisition_id requisitions FK
  person_id persons FK
}
"requisitions" {
  organization_id organizations FK
  job_id jobs FK
  agreement_id agreements FK
}
"interview_slots" {
  organization_id organizations FK
  candidacy_id candidacies FK
  confirmed_by_person_id persons FK
  cancelled_by_person_id persons FK
}
"evaluation_requests" {
  organization_id organizations FK
  job_id jobs FK
  requester_person_id persons FK
  evaluator_person_id persons FK
  interview_slot_id interview_slots FK
  agreement_id agreements FK
}
"agreements" {
  organization_id organizations FK
  person_id persons FK
  thread_id threads FK
  recorded_by_person_id persons FK
}
"match_cards" {
  person_id persons FK
  job_id jobs FK
  organization_id organizations FK
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.organizations](public.organizations.md) | 10 | An employer organization — one hiring company in the shared marketplace, not an isolation boundary. | BASE TABLE |
| [public.jobs](public.jobs.md) | 10 | A company's job posting — the anchor the employer side hangs off: requisitions, briefs, staff assignments, target pools, assessments, fit reports and interview slots (through the candidacy) all key on it. `posting` holds the canonical advertised contract, snapshotted per edit into `job_versions` — the record an Employment Security Act accurate-representation dispute is settled against. Two orthogonal visibility axes and no status column: `published_at` decides whether the market sees the posting at all (ADR-0082) and `assignee_only` decides which staff do (ADR-0149), while hiring state belongs to the ADR-0066 requisition lifecycle. The organization's private side — the registered conditions matching runs on (`job_conditions`) and the brief its own agent talks from (`job_briefs`) — is physically elsewhere by construction; this row is the published face. Mutable, erasable business data, deliberately NOT capture; erasure posture `no_person_data`. | BASE TABLE |
| [public.persons](public.persons.md) | 16 | A human. The single owner of PII (name/email/resume). `subjectToken` is the ONLY handle the append-only capture layer may use — deliberately distinct from `id` so erasing the person destroys the token↔person mapping and capture rows become unlinkable pseudonymous events (see `deletePerson`). | BASE TABLE |
| [public.threads](public.threads.md) | 7 | The ONE chat between a candidate and a company. A job is a topic inside it: every mutual interest between the pair changes the topic, and the earlier topics stay readable as history in `thread_topics`. `subject_kind` / `subject_ref` are the COPY of the current topic — the `thread_topics` row with the greatest `(opened_at, id)` — kept so every reader of "the job this chat is about" reads one column pair; the messaging seam is the only writer of both, in one transaction. A subjectless thread is a free-standing conversation (both NULL, the CHECK below). Single-organization in Stage1 (internal marketplace); cross-organization scouts (Stage2) ride the disclosure gate seam without a shape change. | BASE TABLE |
| [public.candidacies](public.candidacies.md) | 10 | One person's pursuit of one seat (ADR-0066 candidacy contract) — MUTABLE current-state written ONLY by the `ensureCandidacyCore`/`transitionCandidacy` choke points. Carries no PII itself; `person_id` is a real FK ON DELETE CASCADE so the candidacy joins the person-erasure sweep (its append-only history in `candidacy_transitions` survives, as capture must). | BASE TABLE |
| [public.requisitions](public.requisitions.md) | 7 | A seat lifecycle per job OR per agreement (ADR-0066 requisition contract): one IMPLICIT `open` seat per job or per agreed terms, auto-ensured by `ensureCandidacyCore` when the first record opens (ADR-0089, ADR-0229). The seat points at exactly one of the two (`requisitions_seat_check`); `UNIQUE(organization_id, job_id)` and the partial `(organization_id, agreement_id)` unique are the two locks, and the explicit lifecycle (`transitionRequisition`) moves `state` over the job seat's row. The seat carries no headcount and no visibility — the canon defines neither. | BASE TABLE |
| [public.interview_slots](public.interview_slots.md) | 24 | Interview scheduling state per candidacy — the ONE parent: the selection record the employer's first proposal on the mutual pair opened (ADR-0089). Employer-proposed slots plus at most ONE UNDECIDED confirmed slot per candidacy — past confirmed slots with a recorded employer verdict remain as the interviews' record (the partial unique). MUTABLE, ERASABLE operational state — deliberately NOT capture (no `forbid_mutation` trigger): scheduling is coordination, not fact-of-record; the funnel facts live in `candidacy_transitions`. The candidacy FK CASCADEs, so slots ride the person's erasure through it. Written ONLY by the registry's two owners: the `interview-slots.ts` choke points (propose / confirm / cancel / repropose) and `candidacies.ts` (the `passed` verdict stamp). | BASE TABLE |
| [public.evaluation_requests](public.evaluation_requests.md) | 13 | Evaluation request: requester → evaluator × candidate set × the request's seat (a job, or the agreed terms) — the BizReach Assist mode request workflow. MUTABLE, ERASABLE working state (the `candidate_evaluations` posture): every person axis is a real FK ON DELETE CASCADE — the request dies with its requester or evaluator, an item with its candidate — no append-only trigger, never capture. There is deliberately NO status column: status derives at read time from `canceled_at` plus the items' current evaluation state (`resolveEvaluationRequestStatus`), honest regardless of grading path. Writes go ONLY through `packages/db/src/evaluation-requests.ts` (ADR-0101 registration). | BASE TABLE |
| [public.agreements](public.agreements.md) | 11 | An agreement: the fact that a candidate and a company agreed on terms independently of any job posting (product canon §3 6., ADR-0229). The company records it in the pair's chat; the person answers "proceed with this agreement" in Decisions, and the chat's topic becomes the agreement (`thread_topics.kind = 'agreement'`, `ref` = this row's id). The row holds NOTHING of the terms — matchwire does not read or judge the discussion — only who recorded it, when, and the person's answer: history keeps the one sentence that the agreement is independent of any posting. MUTABLE current-state (the `candidacies` posture, not capture: the answer is written once, in place). The candidate's erasure clears `person_id` (SET NULL) and leaves the row: the agreement seat's selection history (`candidacy_transitions`, `match_outcomes`) keeps the seat it was recorded on, read by the same staff as before the erasure (ADR-0149), and a person-less row names nobody — every candidate-facing read keys on `person_id`, so to the candidate side it is no record. Written only by the `agreements.ts` choke (`recordAgreement` / `answerAgreement` / the proposal cores / the sharing-end clock's `lapseAgreementsOfClosedChats`). `thread_id` is NULL while a proposal-born record (`origin = 'proposal'`, the jobless proposal) awaits the person's answer; the interested answer that opens (or re-topics) the pair's chat fills it. A chat-born record always names its chat. | BASE TABLE |
| [public.match_cards](public.match_cards.md) | 12 | Both parties read the same drawn pair. Record the answer on that row so a decision on one side reaches the other. Leave unanswered cards eligible for the daily release (ADR-0235). Each draw derives the reserve from the `frame_matched` ledger and stored ranking. Never persist the reserve. Record exposure separately in `impressions` when drawing the card (ADR-0072). | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
