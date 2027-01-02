# Selection

From agreed terms to a seat, a candidacy, interviews and their evaluation. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"requisitions" ||--o{ "candidacies" : ""
"agreements" |o--o{ "requisitions" : ""
"interview_slots" }o--|| "candidacies" : ""
"employments" }o--o| "candidacies" : ""
"evaluation_request_items" }o--|| "evaluation_requests" : ""
"interview_slots" |o--o{ "evaluation_requests" : ""
"agreements" |o--o{ "evaluation_requests" : ""
"agreements" |o--o{ "material_requests" : ""
"candidacy_decision_records" }o--|| "candidacies" : ""
"agreements" |o--o{ "candidacy_decision_records" : ""
"requisitions" ||--o{ "erased_selection_counts" : ""
"agreements" |o..o{ "delegation_consumptions" : ""
"candidacy_transitions" }o..o| "candidacies" : ""
"agreements" |o..o{ "candidacy_transitions" : ""
"interview_confirmations" }o..o| "candidacies" : ""
"agreements" |o..o{ "interview_confirmations" : ""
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
"candidate_evaluations" {
  organization_id organizations FK
  person_id persons FK
}
"employments" {
  person_id persons FK
  organization_id organizations FK
  candidacy_id candidacies FK
}
"evaluation_request_items" {
  organization_id organizations FK
  request_id evaluation_requests FK
  person_id persons FK
}
"evaluation_requests" {
  organization_id organizations FK
  job_id jobs FK
  requester_person_id persons FK
  evaluator_person_id persons FK
  interview_slot_id interview_slots FK
  agreement_id agreements FK
}
"delegation_consumptions" {
  organization_id organizations FK
  delegation_id candidate_standing_delegations
  person_token persons
  job_id jobs
  agreement_id agreements
}
"candidacy_transitions" {
  organization_id organizations FK
  occurred_at timestamptz PK
  candidacy_id candidacies
  subject_token persons
  job_id jobs
  actor_token persons
  agreement_id agreements
}
"interview_confirmations" {
  organization_id organizations FK
  job_id jobs
  candidacy_ref candidacies
  agreement_id agreements
}
"material_requests" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
  requested_by_person_id persons FK
  resolved_material_id profile_import_sources
  agreement_id agreements FK
}
"candidacy_decision_records" {
  organization_id organizations FK
  candidacy_id candidacies FK
  job_id jobs FK
  person_id persons FK
  agreement_id agreements FK
}
"agreements" {
  organization_id organizations FK
  person_id persons FK
  thread_id threads FK
  recorded_by_person_id persons FK
}
"erased_selection_counts" {
  organization_id organizations PK, FK
  requisition_id requisitions PK, FK
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.candidacies](public.candidacies.md) | 10 | One person's pursuit of one seat (ADR-0066 candidacy contract) — MUTABLE current-state written ONLY by the `ensureCandidacyCore`/`transitionCandidacy` choke points. Carries no PII itself; `person_id` is a real FK ON DELETE CASCADE so the candidacy joins the person-erasure sweep (its append-only history in `candidacy_transitions` survives, as capture must). | BASE TABLE |
| [public.requisitions](public.requisitions.md) | 7 | A seat lifecycle per job OR per agreement (ADR-0066 requisition contract): one IMPLICIT `open` seat per job or per agreed terms, auto-ensured by `ensureCandidacyCore` when the first record opens (ADR-0089, ADR-0229). The seat points at exactly one of the two (`requisitions_seat_check`); `UNIQUE(organization_id, job_id)` and the partial `(organization_id, agreement_id)` unique are the two locks, and the explicit lifecycle (`transitionRequisition`) moves `state` over the job seat's row. The seat carries no headcount and no visibility — the canon defines neither. | BASE TABLE |
| [public.interview_slots](public.interview_slots.md) | 24 | Interview scheduling state per candidacy — the ONE parent: the selection record the employer's first proposal on the mutual pair opened (ADR-0089). Employer-proposed slots plus at most ONE UNDECIDED confirmed slot per candidacy — past confirmed slots with a recorded employer verdict remain as the interviews' record (the partial unique). MUTABLE, ERASABLE operational state — deliberately NOT capture (no `forbid_mutation` trigger): scheduling is coordination, not fact-of-record; the funnel facts live in `candidacy_transitions`. The candidacy FK CASCADEs, so slots ride the person's erasure through it. Written ONLY by the registry's two owners: the `interview-slots.ts` choke points (propose / confirm / cancel / repropose) and `candidacies.ts` (the `passed` verdict stamp). | BASE TABLE |
| [public.candidate_evaluations](public.candidate_evaluations.md) | 7 | Organization-level per-candidate evaluation: one grade axis (S/A/B) and one short note as mutable, erasable working state — the `talent_pools` posture, deliberately NOT capture. `person_id` is a real FK ON DELETE CASCADE: erasure removes the evaluation row structurally (comment free text must die with the person, ADR-0069). ONE evaluation per (organization, person) — person-level triage, never per-pool/per-job. The grade CHECK locks the stored rungs; the vocabulary itself stays a text column validated by Zod (ADR-0091 posture). | BASE TABLE |
| [public.employments](public.employments.md) | 12 | One row per tenure with an organization (ADR-0066). When staff record a hire, `transitionCandidacy` can end the previous tenure and insert the new one in a single transaction. The partial unique index permits only one active tenure per person and organization. Deleting the person erases their tenures. Transition history and the hired outcome record the event. | BASE TABLE |
| [public.evaluation_request_items](public.evaluation_request_items.md) | 9 | One requested candidate of an `evaluation_requests` row — the (request, person) pair the evaluator is being asked to grade, and THE home of that evaluation (the request's seat × evaluator × candidate): the overall grade, the seat's aspects as graded (a job's form, as text snapshots — the form's later edits never reach a saved row; the agreed terms declare none), the comment, and `evaluated_at` (first save). A request completes when every item carries `evaluated_at`; the organization-level `candidate_evaluations` row is a separate quick grade and never completes a request. Unique per pair, and the item dies with either its request or the candidate. | BASE TABLE |
| [public.evaluation_requests](public.evaluation_requests.md) | 13 | Evaluation request: requester → evaluator × candidate set × the request's seat (a job, or the agreed terms) — the BizReach Assist mode request workflow. MUTABLE, ERASABLE working state (the `candidate_evaluations` posture): every person axis is a real FK ON DELETE CASCADE — the request dies with its requester or evaluator, an item with its candidate — no append-only trigger, never capture. There is deliberately NO status column: status derives at read time from `canceled_at` plus the items' current evaluation state (`resolveEvaluationRequestStatus`), honest regardless of grading path. Writes go ONLY through `packages/db/src/evaluation-requests.ts` (ADR-0101 registration). | BASE TABLE |
| [public.delegation_consumptions](public.delegation_consumptions.md) | 10 | The coordinator can answer a slot without a tap from the candidate, so the answer must fail if the same transaction cannot record who acted. Keep identifying details out of the receipt. The slot records the actual answer (ADR-0109). | BASE TABLE |
| [public.candidacy_transitions](public.candidacy_transitions.md) | 12 | Append-only funnel history — one row per candidacy state transition. Funnel events must be captured when they happen because they cannot be reconstructed later. `candidacy_id` is a deliberately FK-less opaque ref: history must survive candidacy erasure. Row shape = the locked `candidacyTransitionEventSchema` (from ≠ to enforced at the write seam) plus the capture axes (`subject_token`, `job_id`). | BASE TABLE |
| [public.interview_confirmations](public.interview_confirmations.md) | 8 | Append-only capture of a candidacy's interview reaching `confirmed` for the first time — the fact "this pair agreed to meet" must survive the erasable operational rows (`candidacies`/`interview_slots` CASCADE with the person; a month's count must not shrink retroactively). One row per candidacy for its lifetime: `UNIQUE(organization_id, candidacy_ref)` makes recording idempotent, so cancel → re-confirm on the same record appends nothing. `candidacy_ref` is a deliberately FK-less opaque ref (the `candidacy_transitions.candidacy_id` posture) — erasure must not cascade into the ledger. Written ONLY inside `confirmInterviewSlot`'s transaction (capture and product fact move together). The core reads it for the employer report and the job funnel only: the first confirmation reaches `interviewing`. It keeps no usage count over it (counts for billing and usage are the EE module's, ADR-0037); in EE, billing and the usage tab read it as the consumption before the instant its own env setting names and as the denominator of the integrity scan's mutual-to-confirmation ratio. No column names a person: the candidate's pseudonymous token was written here and never read, and the row is the confirmation rather than the candidate (product canon §3-8), so the ledger carries no person reference at all. | BASE TABLE |
| [public.material_requests](public.material_requests.md) | 18 | A share request (ADR-0163) — one employer ask for one shareable on the (organization, job, person) pair axis (one axis covers every candidacy of the pair). The asked `kind` is a material kind OR a subject kind (`identity` — the person's name; one grammar for every shareable, D-038). Five origins share the object: `declaration` rows are generated from the job posting's declared submission materials at milestone reach, `adhoc` rows are filed by a staff member from the selection room, `offer` rows are the platform's own identity ask when a candidacy reaches `offered` while the name is still closed (the floor under acceptance, ADR-0200), `interview` rows are its contact asks at a confirmed interview, and `company_stage` rows are its asks for the name or a contact channel at the stage the organization set (`organizations.name_request_stage` / `contact_request_stage`). MUTABLE, ERASABLE working state, deliberately NOT capture (the `interview_slots` posture); a request is a TRANSACTION beside the consent streams — fulfilment lands as an ordinary grant on the asked subject's own stream (`company_granted` for a material, `consent_records` for the name), declining writes NO consent event (only this row's status). The `note` is a plain column, not a message ref: requests are filed from thread-less faces and the whole row CASCADEs with its person, so erasability holds without a spine. A new round is a NEW row; only the `open` partial unique constrains multiplicity. Written ONLY through the `src/material-requests.ts` choke points. | BASE TABLE |
| [public.candidacy_decision_records](public.candidacy_decision_records.md) | 11 | Candidacy decision records — the append-only ledger of what a staff decision RECORDED: the stage's aspect answers as text snapshots (same jsonb shape as `evaluation_request_items.aspect_answers`) plus the two notes — deciding factor (`deciding_note`) and questions to clarify in the interview (`handoff_note`, the read seam the interview evaluation surface opens with). One decision writes at most ONE row, inside the deciding verb's own transaction, and an all-blank record writes none — "recorded" and "didn't" never blur, and the decision's own fact stays in `candidacy_transitions` (or the slot verdict). Append-only by CHOKE discipline — the DB layer carries NO `forbid_mutation` trigger, because `person_id` and `organization_id` CASCADE must run (the ledger dies with its person and its organization), so the two deciding chokes are the only writers and neither updates nor deletes: a re-decision after a decline release appends a NEW row, and readers take the latest. `stage` stays a text column validated by Zod at the choke (ADR-0091 posture). Org-internal, never candidate-visible; the candidate axis is a real FK ON DELETE CASCADE — the ledger dies with its person. Two stages share the home: `doc` rows ride `transitionCandidacy`, `interview` rows ride `recordInterviewVerdict` (deciding factor only: aspect answers stay in the evaluation items, handoff stays NULL). | BASE TABLE |
| [public.agreements](public.agreements.md) | 11 | An agreement: the fact that a candidate and a company agreed on terms independently of any job posting (product canon §3 6., ADR-0229). The company records it in the pair's chat; the person answers "proceed with this agreement" in Decisions, and the chat's topic becomes the agreement (`thread_topics.kind = 'agreement'`, `ref` = this row's id). The row holds NOTHING of the terms — matchwire does not read or judge the discussion — only who recorded it, when, and the person's answer: history keeps the one sentence that the agreement is independent of any posting. MUTABLE current-state (the `candidacies` posture, not capture: the answer is written once, in place). The candidate's erasure clears `person_id` (SET NULL) and leaves the row: the agreement seat's selection history (`candidacy_transitions`, `match_outcomes`) keeps the seat it was recorded on, read by the same staff as before the erasure (ADR-0149), and a person-less row names nobody — every candidate-facing read keys on `person_id`, so to the candidate side it is no record. Written only by the `agreements.ts` choke (`recordAgreement` / `answerAgreement` / the proposal cores / the sharing-end clock's `lapseAgreementsOfClosedChats`). `thread_id` is NULL while a proposal-born record (`origin = 'proposal'`, the jobless proposal) awaits the person's answer; the interested answer that opens (or re-topics) the pair's chat fills it. A chat-born record always names its chat. | BASE TABLE |
| [public.erased_selection_counts](public.erased_selection_counts.md) | 6 | Openings lost from the activity and job counts on erasure (ADR-0092). The seat's creation time is the start of these counts. Each recent opening contributes one deadline, sorted without any link to the original record. | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
