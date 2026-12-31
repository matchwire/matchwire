# public.interview_slots

## Description

Interview scheduling state per candidacy — the ONE parent: the selection record the employer's first proposal on the mutual pair opened (ADR-0089). Employer-proposed slots plus at most ONE UNDECIDED confirmed slot per candidacy — past confirmed slots with a recorded employer verdict remain as the interviews' record (the partial unique). MUTABLE, ERASABLE operational state — deliberately NOT capture (no `forbid_mutation` trigger): scheduling is coordination, not fact-of-record; the funnel facts live in `candidacy_transitions`. The candidacy FK CASCADEs, so slots ride the person's erasure through it. Written ONLY by the registry's two owners: the `interview-slots.ts` choke points (propose / confirm / cancel / repropose) and `candidacies.ts` (the `passed` verdict stamp).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false | [public.evaluation_requests](public.evaluation_requests.md) |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| candidacy_id | uuid |  | false |  | [public.candidacies](public.candidacies.md) |  |
| starts_at | timestamp with time zone |  | false |  |  |  |
| ends_at | timestamp with time zone |  | true |  |  |  |
| status | text | 'proposed'::text | false |  |  |  |
| created_at | timestamp with time zone | now() | false |  |  |  |
| updated_at | timestamp with time zone | now() | false |  |  |  |
| candidate_response | text |  | true |  |  | The candidate's latest response is a mutable attribute, never a status: null means unresponded, latest wins, and only `respondToInterviewSlot` writes it. An explicit 'declined' refuses `confirmInterviewSlot` (the minimal mutuality gate). |
| responded_at | timestamp with time zone |  | true |  |  |  |
| confirmed_by_person_id | uuid |  | true |  | [public.persons](public.persons.md) | Who confirmed the slot: the decision log actor axis, written by `confirmInterviewSlot` when its caller states an actor (the web confirm action passes the session person; MCP confirm passes nothing = NULL — a credential is not always a person). Nullable + SET NULL on erasure (the `thread_workstates.assignee_person_id` posture): NULL rows simply never appear on the record surface — no invented names. |
| confirmed_at | timestamp with time zone |  | true |  |  | When the one-shot confirmation happened: the record surface's immutable `decided_at` key. `updated_at` cannot serve because a later candidate response also updates the row and would silently move the decision time. |
| cancelled_by_person_id | uuid |  | true |  | [public.persons](public.persons.md) | Which staff person cancelled: the `confirmed_by_person_id` mirror, written by `reproposeInterviewSlots` (the recorded reproposal of proposed slots) and by `cancelInterviewSlot` when a CONFIRMED interview is cancelled with a stated actor (the web hands pass the session person; MCP passes nothing = NULL — a credential is not always a person). A proposed slot's plain withdrawal and the expiry sweep write nothing. The decision-log read tells the two recorded shapes apart structurally by `confirmed_at` (NULL = reproposal, NOT NULL = a confirmed interview's cancellation). SET NULL on the staff person's erasure — a NULL actor row simply never renders a name (no invented names). |
| cancelled_at | timestamp with time zone |  | true |  |  | When the cancellation was recorded: the repropose's shared single instant (one verb call creates one `cancelled_at` across every slot it cancels — the decision log group key) and the confirmed interview's cancellation instant (its decision-log `decided_at`, the notification's `occurredAt` and the calendar CANCEL's DTSTAMP). Immutable once written: no transition leaves `cancelled`, and responses refuse cancelled slots. |
| candidate_verdict | text |  | true |  |  | The post-interview result pair, anchored on THIS slot (= this one interview's result — slot-anchored so a future rounds redesign extends to N pairs without new vocabulary). Both are mutable operational attributes (the `candidate_response` posture), never statuses and never capture; the funnel truth stays `candidacy_transitions` (negative verdicts compose the terminal transition in the same transaction — no second truth). Candidate side: written only by `recordCandidateInterviewVerdict`. |
| candidate_verdict_at | timestamp with time zone |  | true |  |  |  |
| employer_verdict | text |  | true |  |  | Employer side: written by `recordInterviewVerdict`, plus ONE audited second writer — `transitionCandidacy`'s offered/accepted entry stamps `passed` on the unverdicted completed slot so the pair reading always closes on the slot row (see CHOKE_WRITE_PROTECTION). |
| employer_verdict_at | timestamp with time zone |  | true |  |  |  |
| debrief_reminder_count | integer | 0 | false |  |  | The debrief re-ask fold: the read-side fold of the `notification_deliveries` ledger for `interview_debrief_reminder` — how many times this slot's still-unanswered candidate verdict has been re-asked, and when the last re-ask went out. Stamped only by `stampInterviewDebriefReminder`, in the SAME transaction as the publish, so ledger and fold never disagree (the `evaluation_requests.reminder_count` posture). Slot-side by design: the unanswered fact (`candidate_verdict IS NULL`) is a slot column, and a next interview's new slot starts its own count at zero. |
| debrief_last_reminded_at | timestamp with time zone |  | true |  |  |  |
| contact | jsonb |  | true |  |  | The employer's day-of contact for THIS interview (ADR-0217): stated at proposal, frozen with the slot (a different contact is a new proposal), NULL = not stated. One `JobContact` document — the posting's own shape and ceilings, guarded by the same Zod at the two propose choke points (the `jobs.posting` jsonb posture, no CHECK). Nothing is copied from the posting: every face resolves `contact ?? posting.contact` through `resolveInterviewDayOfContact`. |
| cancelled_by | text |  | true |  |  | Which SIDE cancelled a confirmed interview (product canon §3 8: recorded with who and when). The side, not the person, so the fact survives `cancelled_by_person_id`'s SET NULL and the candidate's own cancellation, which names no staff person. Written by `cancelInterviewSlot` for a confirmed slot and by `reproposeInterviewSlots` (always 'employer'); a proposed slot's plain withdrawal and the sweep leave it NULL. Mirrors `interviewSlotCancelledBySchema`. |
| candidate_availability_note | text |  | true |  |  | The candidate's own words about the times that suit them, written by `respondToInterviewSlot` beside a `declined` response only (`interviewSlotAvailabilityNoteSchema` is the boundary: trimmed, empty = NULL). Material for the company's next proposal, never a reason; the person's text, so it dies with the slot's CASCADE on erasure. |
| candidate_availability_registered_at | timestamp with time zone |  | true |  |  | When the note above became registered availability: stamped by `markAvailabilityNoteRegistered` in the one transaction that also levels the converted intervals into `availability_slots`, so the candidate's "registered" sentence never stands without rows nor rows without it. NULL = no note, or the words could not be read (nothing registered; the words still reach the company). The NULL check is what makes the conversion once per slot, structurally. |

## Viewpoints

| Name | Definition |
| ---- | ---------- |
| [Evaluation and interviews](viewpoint-evaluation-and-interviews.md) | Asking a colleague to evaluate a candidate — against the job's own evaluation form — and the scheduling seam that turns availability into a confirmed interview.<br /> |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| interview_slots_cancelled_by_check | CHECK | CHECK (((cancelled_by IS NULL) OR (cancelled_by = ANY (ARRAY['candidate'::text, 'employer'::text])))) |
| interview_slots_candidate_response_check | CHECK | CHECK (((candidate_response IS NULL) OR (candidate_response = ANY (ARRAY['accepted'::text, 'declined'::text])))) |
| interview_slots_candidate_verdict_check | CHECK | CHECK (((candidate_verdict IS NULL) OR (candidate_verdict = ANY (ARRAY['continue'::text, 'withdraw'::text])))) |
| interview_slots_date_order_check | CHECK | CHECK (((ends_at IS NULL) OR (starts_at < ends_at))) |
| interview_slots_employer_verdict_check | CHECK | CHECK (((employer_verdict IS NULL) OR (employer_verdict = ANY (ARRAY['passed'::text, 'declined'::text])))) |
| interview_slots_status_check | CHECK | CHECK ((status = ANY (ARRAY['proposed'::text, 'confirmed'::text, 'cancelled'::text]))) |
| interview_slots_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| interview_slots_cancelled_by_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (cancelled_by_person_id) REFERENCES persons(id) ON DELETE SET NULL |
| interview_slots_confirmed_by_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (confirmed_by_person_id) REFERENCES persons(id) ON DELETE SET NULL |
| interview_slots_candidacy_id_candidacies_id_fk | FOREIGN KEY | FOREIGN KEY (candidacy_id) REFERENCES candidacies(id) ON DELETE CASCADE |
| interview_slots_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| interview_slots_pkey | CREATE UNIQUE INDEX interview_slots_pkey ON public.interview_slots USING btree (id) |
| interview_slots_candidacy_id_idx | CREATE INDEX interview_slots_candidacy_id_idx ON public.interview_slots USING btree (candidacy_id) |
| interview_slots_organization_id_idx | CREATE INDEX interview_slots_organization_id_idx ON public.interview_slots USING btree (organization_id) |
| interview_slots_confirmed_unique | CREATE UNIQUE INDEX interview_slots_confirmed_unique ON public.interview_slots USING btree (organization_id, candidacy_id) WHERE ((status = 'confirmed'::text) AND (employer_verdict IS NULL)) |

## Relations

```mermaid
erDiagram

"public.evaluation_requests" }o--o| "public.interview_slots" : ""
"public.interview_slots" }o--|| "public.organizations" : ""
"public.interview_slots" }o--|| "public.candidacies" : ""
"public.interview_slots" }o--o| "public.persons" : ""
"public.interview_slots" }o--o| "public.persons" : ""

"public.interview_slots" {
  uuid id
  uuid organization_id FK
  uuid candidacy_id FK
  timestamp_with_time_zone starts_at
  timestamp_with_time_zone ends_at
  text status
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text candidate_response
  timestamp_with_time_zone responded_at
  uuid confirmed_by_person_id FK
  timestamp_with_time_zone confirmed_at
  uuid cancelled_by_person_id FK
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
"public.evaluation_requests" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid requester_person_id FK
  uuid evaluator_person_id FK
  timestamp_with_time_zone canceled_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text origin
  uuid interview_slot_id FK
  timestamp_with_time_zone last_reminded_at
  integer reminder_count
  uuid agreement_id FK
}
"public.organizations" {
  uuid id
  text name
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  boolean require_staff_two_factor
  timestamp_with_time_zone first_publication_at
  uuid first_publication_job_id
  boolean publication_history_known
  text name_request_stage
  text contact_request_stage
}
"public.candidacies" {
  uuid id
  uuid organization_id FK
  uuid requisition_id FK
  uuid person_id FK
  text state
  integer profile_version
  timestamp_with_time_zone applied_at
  timestamp_with_time_zone state_changed_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.persons" {
  uuid id
  uuid subject_token
  text name
  text email
  jsonb resume
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text time_zone
  timestamp_with_time_zone onboarded_at
  text locale
  text avatar_ref
  text avatar_display_ref
  integer interview_lead_time_value
  text interview_lead_time_unit
  text phone
  boolean phone_contact_use
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
