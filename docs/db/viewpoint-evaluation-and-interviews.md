# Evaluation and interviews

## Description

Asking a colleague to evaluate a candidate — against the job's own evaluation form — and the scheduling seam that turns availability into a confirmed interview.  


## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.interview_slots](public.interview_slots.md) | 24 | Interview scheduling state per candidacy — the ONE parent: the selection record the employer's first proposal on the mutual pair opened (ADR-0089). Employer-proposed slots plus at most ONE UNDECIDED confirmed slot per candidacy — past confirmed slots with a recorded employer verdict remain as the interviews' record (the partial unique). MUTABLE, ERASABLE operational state — deliberately NOT capture (no `forbid_mutation` trigger): scheduling is coordination, not fact-of-record; the funnel facts live in `candidacy_transitions`. The candidacy FK CASCADEs, so slots ride the person's erasure through it. Written ONLY by the registry's two owners: the `interview-slots.ts` choke points (propose / confirm / cancel / repropose) and `candidacies.ts` (the `passed` verdict stamp). | BASE TABLE |
| [public.candidate_evaluations](public.candidate_evaluations.md) | 7 | Organization-level per-candidate evaluation: one grade axis (S/A/B) and one short note as mutable, erasable working state — the `talent_pools` posture, deliberately NOT capture. `person_id` is a real FK ON DELETE CASCADE: erasure removes the evaluation row structurally (comment free text must die with the person, ADR-0069). ONE evaluation per (organization, person) — person-level triage, never per-pool/per-job. The grade CHECK locks the stored rungs; the vocabulary itself stays a text column validated by Zod (ADR-0091 posture). | BASE TABLE |
| [public.evaluation_request_items](public.evaluation_request_items.md) | 9 | One requested candidate of an `evaluation_requests` row — the (request, person) pair the evaluator is being asked to grade, and THE home of that evaluation (the request's seat × evaluator × candidate): the overall grade, the seat's aspects as graded (a job's form, as text snapshots — the form's later edits never reach a saved row; the agreed terms declare none), the comment, and `evaluated_at` (first save). A request completes when every item carries `evaluated_at`; the organization-level `candidate_evaluations` row is a separate quick grade and never completes a request. Unique per pair, and the item dies with either its request or the candidate. | BASE TABLE |
| [public.evaluation_requests](public.evaluation_requests.md) | 13 | Evaluation request: requester → evaluator × candidate set × the request's seat (a job, or the agreed terms) — the BizReach Assist mode request workflow. MUTABLE, ERASABLE working state (the `candidate_evaluations` posture): every person axis is a real FK ON DELETE CASCADE — the request dies with its requester or evaluator, an item with its candidate — no append-only trigger, never capture. There is deliberately NO status column: status derives at read time from `canceled_at` plus the items' current evaluation state (`resolveEvaluationRequestStatus`), honest regardless of grading path. Writes go ONLY through `packages/db/src/evaluation-requests.ts` (ADR-0101 registration). | BASE TABLE |
| [public.availability_slots](public.availability_slots.md) | 6 | The candidate's available times use real date-time availability slots. Organization-wide (one list per person, shared across every job/company), person-OWNED and erasable — deliberately NOT capture (no `forbid_mutation` trigger; rows are only ever added and hard-DELETEd, so no `updated_at`). Contents are NEVER disclosed to the counterpart: they are only the candidate side's response and filtering material. Written by the `availability-slots.ts` choke point (ADR-0101); `person_id` CASCADEs so the slots join the person-erasure sweep. The weekday×time recurring-pattern design is abolished — every row is a real instant interval. | BASE TABLE |
| [public.interview_confirmations](public.interview_confirmations.md) | 8 | Append-only capture of a candidacy's interview reaching `confirmed` for the first time — the fact "this pair agreed to meet" must survive the erasable operational rows (`candidacies`/`interview_slots` CASCADE with the person; a month's count must not shrink retroactively). One row per candidacy for its lifetime: `UNIQUE(organization_id, candidacy_ref)` makes recording idempotent, so cancel → re-confirm on the same record appends nothing. `candidacy_ref` is a deliberately FK-less opaque ref (the `candidacy_transitions.candidacy_id` posture) — erasure must not cascade into the ledger. Written ONLY inside `confirmInterviewSlot`'s transaction (capture and product fact move together). The core reads it for the employer report and the job funnel only: the first confirmation reaches `interviewing`. It keeps no usage count over it (counts for billing and usage are the EE module's, ADR-0037); in EE, billing and the usage tab read it as the consumption before the instant its own env setting names and as the denominator of the integrity scan's mutual-to-confirmation ratio. No column names a person: the candidate's pseudonymous token was written here and never read, and the row is the confirmation rather than the candidate (product canon §3-8), so the ledger carries no person reference at all. | BASE TABLE |
| [public.job_evaluation_forms](public.job_evaluation_forms.md) | 4 | Per-job evaluation form: the two-lane ASPECT document (`jobEvaluationFormSchema`) — a `doc` (document screening) and an `interview` (interview) lane, each an ordered array of typed aspects (choice/multi/text × required). A job-scoped operational setting — never joined into any candidate-facing projection, never part of the posting. One row per job, created lazily on the first aspect; an absent row reads as the empty form. No person-referencing columns (`no_person_data`). Writes go ONLY through `packages/db/src/job-evaluation-forms.ts` (ADR-0101 registration). | BASE TABLE |

## Relations

```mermaid
erDiagram

"public.evaluation_request_items" }o--|| "public.evaluation_requests" : ""
"public.evaluation_requests" }o--o| "public.interview_slots" : ""

"public.interview_slots" {
  uuid id
  uuid organization_id
  uuid candidacy_id
  timestamp_with_time_zone starts_at
  timestamp_with_time_zone ends_at
  text status
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text candidate_response
  timestamp_with_time_zone responded_at
  uuid confirmed_by_person_id
  timestamp_with_time_zone confirmed_at
  uuid cancelled_by_person_id
  timestamp_with_time_zone cancelled_at
  text candidate_verdict
  timestamp_with_time_zone candidate_verdict_at
  text employer_verdict
  timestamp_with_time_zone employer_verdict_at
  integer debrief_reminder_count
  timestamp_with_time_zone debrief_last_reminded_at
  jsonb contact
  text cancelled_by
  text candidate_availability_note
  timestamp_with_time_zone candidate_availability_registered_at
}
"public.candidate_evaluations" {
  uuid id
  uuid organization_id
  uuid person_id
  text grade
  text note
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.evaluation_request_items" {
  uuid id
  uuid organization_id
  uuid request_id
  uuid person_id
  timestamp_with_time_zone created_at
  text grade
  jsonb aspect_answers
  text note
  timestamp_with_time_zone evaluated_at
}
"public.evaluation_requests" {
  uuid id
  uuid organization_id
  uuid job_id
  uuid requester_person_id
  uuid evaluator_person_id
  timestamp_with_time_zone canceled_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text origin
  uuid interview_slot_id
  timestamp_with_time_zone last_reminded_at
  integer reminder_count
  uuid agreement_id
}
"public.availability_slots" {
  uuid id
  uuid person_id
  timestamp_with_time_zone starts_at
  timestamp_with_time_zone ends_at
  text source
  timestamp_with_time_zone created_at
}
"public.interview_confirmations" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid organization_id
  uuid job_id
  uuid candidacy_ref
  uuid agreement_id
}
"public.job_evaluation_forms" {
  uuid job_id
  uuid organization_id
  jsonb aspects
  timestamp_with_time_zone created_at
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
