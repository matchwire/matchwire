# Jobs

One posting, its private brief and its publication outside the market. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"jobs" ||--o{ "job_versions" : ""
"jobs" ||--o| "job_briefs" : ""
"jobs" ||--o{ "job_staff_assignments" : ""
"jobs" ||--o{ "employer_ask_responses" : ""
"jobs" ||--o{ "job_brief_criteria" : ""
"jobs" ||--o{ "job_brief_versions" : ""
"jobs" ||--o{ "job_brief_revision_proposals" : ""
"jobs" ||--o| "job_evaluation_forms" : ""
"jobs" ||--o{ "job_external_publications" : ""
"jobs" ||--o{ "job_external_publication_changes" : ""
"jobs" ||--o{ "job_conditions" : ""
"jobs" |o..o{ "job_publication_outbox" : ""
"jobs" |o..o{ "job_publication_deliveries" : ""
"jobs" {
  organization_id organizations FK
}
"job_versions" {
  organization_id organizations FK
  job_id jobs FK
}
"job_briefs" {
  organization_id organizations FK
  job_id jobs FK
}
"job_staff_assignments" {
  organization_id organizations FK
  job_id jobs FK
  person_id persons FK
}
"employer_ask_responses" {
  organization_id organizations FK
  job_id jobs FK
}
"job_brief_criteria" {
  organization_id organizations FK
  job_id jobs FK
}
"job_brief_versions" {
  organization_id organizations FK
  job_id jobs FK
}
"job_brief_revision_proposals" {
  organization_id organizations FK
  job_id jobs FK
}
"job_evaluation_forms" {
  job_id jobs PK, FK
  organization_id organizations FK
}
"job_external_publications" {
  job_id jobs PK, FK
  organization_id organizations FK
}
"job_external_publication_changes" {
  job_id jobs FK
  organization_id organizations FK
  subject_token persons
}
"job_conditions" {
  organization_id organizations FK
  job_id jobs FK
}
"job_publication_outbox" {
  job_id jobs
  organization_id organizations FK
}
"job_publication_deliveries" {
  destination text PK
  job_id jobs PK
  public_version integer PK
  organization_id organizations FK
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.jobs](public.jobs.md) | 10 | A company's job posting — the anchor the employer side hangs off: requisitions, briefs, staff assignments, target pools, assessments, fit reports and interview slots (through the candidacy) all key on it. `posting` holds the canonical advertised contract, snapshotted per edit into `job_versions` — the record an Employment Security Act accurate-representation dispute is settled against. Two orthogonal visibility axes and no status column: `published_at` decides whether the market sees the posting at all (ADR-0082) and `assignee_only` decides which staff do (ADR-0149), while hiring state belongs to the ADR-0066 requisition lifecycle. The organization's private side — the registered conditions matching runs on (`job_conditions`) and the brief its own agent talks from (`job_briefs`) — is physically elsewhere by construction; this row is the published face. Mutable, erasable business data, deliberately NOT capture; erasure posture `no_person_data`. | BASE TABLE |
| [public.job_versions](public.job_versions.md) | 6 | Full posting snapshots, one row per version: the append-only history of ADVERTISED working conditions — exactly the record that Employment Security Act accurate-representation disputes need — and the optimistic-concurrency token for saves. Mirrors `profile_versions`: append-only by write discipline (no `updatedAt`) but DELETABLE — erasure follows the job (ON DELETE CASCADE), unlike the capture layer. | BASE TABLE |
| [public.job_briefs](public.job_briefs.md) | 12 | Private per-job brief for the organization's agent: meet criteria, decline criteria, salary latitude, and job-specific talking points. ONE row per job (`UNIQUE(job_id)`, the upsert conflict target), with four nullable free-text columns (the `JOB_BRIEF_FIELDS` of `packages/schema/src/job-brief.ts`). The fields are deliberately unstructured because only the organization's agent reads them; they are never published, matched, shown to candidates, or projected into chunks. Written ONLY through `saveJobBrief` (`job-briefs.ts`, CHOKE_WRITE_PROTECTION per ADR-0101). Mutable business data, deliberately NOT capture — no append-only trigger and no person-referencing columns (erasure posture `no_person_data`). The row dies with its job (FK CASCADE). Keeping it physically separate from the public `jobs.posting` and `job_versions` contract IS the disclosure boundary. | BASE TABLE |
| [public.job_staff_assignments](public.job_staff_assignments.md) | 6 | Per-job staff assignments: owners (plural) and interviewers. One row per (person, role); the role is `text` + CHECK, with the Zod enum at the choke points as the only validator (the `org_memberships` regime, never a PG enum). Written ONLY through `saveJobPeople` (`job-staff.ts`, CHOKE_WRITE_PROTECTION per ADR-0101). An assignment is a routing hint, never a decision permission. ONE deliberate exception (ADR-0149): assignment is the staff-side VISIBILITY axis — `jobStaffVisibilitySql` derives from these rows for `assignee_only` jobs. Mutable relation, deliberately NOT capture (the `org_memberships` posture): the person FK CASCADE removes assignments on erasure (`erased_cascade`), and the job FK CASCADE removes them with the job. Assignments are not projected into chunks and never influence candidate search. | BASE TABLE |
| [public.employer_ask_responses](public.employer_ask_responses.md) | 7 | Employer ask response: the organization's answer (Yes / No / Later / Viewed draft) to ONE derived employer ask. The asks themselves are never persisted (read-time evaluation over the report read model — the `suggestion_dismissals` posture, employer edition); only the response row exists, ONE per `(organization, job, rule, ref_key)` with latest-wins upsert (the conflict target). Mutable, erasable organization working state — deliberately NOT capture (no append-only trigger), structurally PRIVATE (the writer publishes no notification, no interest, no impression), and with no person columns (`no_person_data`). Dies with its job (FK CASCADE). `rule`/`response` are text validated at the seam (never a PG enum); written ONLY through `respondToAsk` (`employer-asks.ts`, ADR-0101). | BASE TABLE |
| [public.job_brief_criteria](public.job_brief_criteria.md) | 8 | Evaluation criteria derived from ONE version of the job's brief: the structured face of the brief's free-text meet/decline fields, at most 8 one-sentence criteria (`jobBriefCriteriaPayloadSchema`). One row per (job, brief version) — old versions are retained so a stored fit report can always resolve the exact criteria text it judged.<br /><br />MUTABLE, ERASABLE work product — never capture: the `candidate_job_assessments` posture (no `forbid_mutation` trigger, not in the capture-partition universe); rebuilt when the derivation prompt or digest inputs change. No person-referencing columns (`no_person_data`). Brief-derived text NEVER leaves the employer realm — same disclosure boundary as `job_briefs`. Writes go ONLY through `packages/db/src/job-brief-criteria.ts` (ADR-0101 registration). | BASE TABLE |
| [public.job_brief_versions](public.job_brief_versions.md) | 5 | One row per version of a job's private brief. The row records when that version was saved and holds none of its text: `job_briefs` keeps the current brief, and a past version cannot be read back. The daily revision scan reads the current version's `created_at` as its anchor. Append-only by write discipline (no `updatedAt`, writes only through the real-change arms of `job-briefs.ts`) but DELETABLE — erasure follows the job (ON DELETE CASCADE), unlike the capture layer; deliberately NO `forbid_mutation` trigger, so this table is NOT in the capture-partition universe. Same disclosure boundary as `job_briefs`: never published, never matched, never shown to candidates, never projected into chunks. | BASE TABLE |
| [public.job_brief_revision_proposals](public.job_brief_revision_proposals.md) | 12 | Brief-revision proposals: the accumulated decline reasons and evaluation notes of ONE job, folded by the daily scan into a HUMAN-APPROVABLE edit proposal — never applied without approval. One work-product row per generation: the `brief_version` it presupposes, the seated `payload` (refs-only evidence — note text stays with its erasable source rows), the `input_digest` (brief version + evidence id/time series + locale — the same-grounds re-proposal stop), and the decision (`status`/`decided_at`). The partial unique keeps AT MOST ONE pending proposal per job ("propose in one batch", mechanized). MUTABLE, ERASABLE, org-owned — never capture. No person-referencing columns (`no_person_data`). The vocabulary never crosses to the candidate side: no candidate-facing wire field, no MCP contract, no notification. Written ONLY by the `job-brief-revision-proposals.ts` choke module; approval composes and saves through `saveJobBrief` in the SAME transaction, so the ADR-0146 lint and the version row stay on the one entry path. | BASE TABLE |
| [public.job_evaluation_forms](public.job_evaluation_forms.md) | 4 | Per-job evaluation form: the two-lane ASPECT document (`jobEvaluationFormSchema`) — a `doc` (document screening) and an `interview` (interview) lane, each an ordered array of typed aspects (choice/multi/text × required). A job-scoped operational setting — never joined into any candidate-facing projection, never part of the posting. One row per job, created lazily on the first aspect; an absent row reads as the empty form. No person-referencing columns (`no_person_data`). Writes go ONLY through `packages/db/src/job-evaluation-forms.ts` (ADR-0101 registration). | BASE TABLE |
| [public.job_external_publications](public.job_external_publications.md) | 10 | Explicit external-publication permission, independent of market visibility. Absence means market-only/version 0; the migration backfills nothing, and only the grant/withdraw choke pair (`job-external-publication.ts`) changes a row. Original employer, first delivery, content delivery and expiry dates are independent facts. Org-owned business data survives person erasure and dies with its job; this is not capture (ADR-0082). | BASE TABLE |
| [public.job_external_publication_changes](public.job_external_publication_changes.md) | 12 | Deletable history of external-permission changes, unique per job/version: the grant/withdraw choke appends the row of each new permission version in the same transaction as the version bump (`job-external-publication.ts`). Attribution preserves only the authority callback's pseudonymous subject, kind and nonsecret internal references. No person, credential or client FK: staff erasure and credential cleanup do not rewrite history. The job's deletion cascades; this is business history, not capture (ADR-0082). | BASE TABLE |
| [public.job_conditions](public.job_conditions.md) | 10 | The organization's registered JOB conditions (product canon §2): one row per condition the staff wrote for ONE posting, in the candidate side's private-condition row shape — `text` exactly as written, a display `position`, the closed `classification`, the `enabled` switch and, exactly for `auto`, one compiled rule that rejects (`jobConditionRuleSchema`). The row is classified ONCE at save time (ADR-0167); matching runs only the deterministic rule, never the text. Organization-attributed business data about the seat (`organization_id` NOT NULL, dies with its job — FK CASCADE); no person axis (`no_person_data`). The rows live OUTSIDE `jobs.posting` by construction: no candidate-facing projection, no chunk and no public posting reaches them (the `job_briefs` disclosure boundary). Written ONLY through `packages/db/src/job-conditions.ts` (ADR-0101 registration). For staff comparisons, `listJobConditionRows` checks the organization and staff viewer before returning all rows in display order, including paused conditions and those without an automatic rule. When matching people to a published job, the engine uses `jobConditionRejectSql` in `match-eligibility.ts` to exclude a pair only when an enabled automatic rejection rule definitely applies. | BASE TABLE |
| [public.job_publication_outbox](public.job_publication_outbox.md) | 6 | The versioned publication outbox — the job's public URL lifecycle as a per-job monotone event series for the delivery adapters (Google, IndexNow) to read. Every choke that changes an input of the ONE public judgement (`getPublicJobFace`) appends one row in its own transaction through `job-publication-outbox.ts`, the expiry sweep appends the reached deadlines, and the deletion tombstone trigger appends the last word after `jobs` loses a row. `kind` states what the URL IS at that instant (`updated` = public now, `removed` = not public now), never a state name. No FK to `jobs` on purpose: a deleted job's tombstone must survive it. The organization FK cascades like every org-attributed table's (the organization ruling admits no third category): an organization's deletion takes its URLs' history with it. No person, body, contact or attribution — ids, versions and instants only. `public_version` is the per-job order: the delivery side reads each job's newest version and reconciles it with `job_publication_deliveries`, so an older version is never a candidate. Global `id` orders the candidates (oldest first) and is never a cursor. | BASE TABLE |
| [public.job_publication_deliveries](public.job_publication_deliveries.md) | 12 | The delivery receipts — what one destination (Google's Indexing API, IndexNow) was told about one `public_version` of one job URL. One row per (destination, job, version), so each destination keeps its own record and neither reads the other's. `status` is where the receipt stands and `last_outcome` what the last attempt met; `accepted` means the destination took the notification, never that anything was indexed or removed. No FK to `jobs`, like the outbox it reconciles against: a receipt for a deleted job's tombstone must be writable. The organization FK cascades (the organization ruling). No URL, body, person, key, token or response body — ids, a version, vocabulary words, a count and instants only. Written ONLY through `job-publication-delivery.ts`; nothing in the product reads it. | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
