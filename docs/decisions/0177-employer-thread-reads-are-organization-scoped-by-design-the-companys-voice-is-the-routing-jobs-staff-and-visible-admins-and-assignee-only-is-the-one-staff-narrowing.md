# 0177 — Employer thread reads are organization-scoped by design — the company's voice is the routing job's staff and visible admins, and assignee_only is the one staff narrowing

Status: Accepted (2026-08-15, revised 2026-10-14)

## Context

The employer message inbox reads every thread its organization owns: the paged
list, the status counts, and the thread detail narrow by `organization_id`
(ADR-0067) and by the ADR-0149 job-visibility predicate, and by nothing else. A
staff member holding no `thread_participants` row reads a thread exactly as a
participant does. The write side of the same spine has the opposite shape:
ADR-0069's `postMessage` proves the sender's VOICE on the declared side before
it appends a row — on the employer side, the routing job's assigned staff and
the admins who can see it (`threadEmployerVoiceSql`). The earlier change restricted writes and left access to reads undecided. This ADR
settles it.

Read as an isolated fact, org-wide readability looks like a fence someone forgot
to build. It is the inbox's premise instead. `thread_workstates` is an
organization-level triage queue — status and assignee are facts about the
organization's handling of a conversation, and a thread with no workstate row
zero-fills to `open` + unassigned — so an unclaimed thread has to be readable by
whoever picks it up. Handover, a second interviewer, an escalation, and a
recruiter's departure all rest on the same premise. ADR-0149 shipped
`jobs.assignee_only` as "the one exception" to "assignment is a routing hint,
never a permission" precisely because the default was, and remains, org-wide; if
the write fence already fenced reads, that exception would be redundant for
threads. The asymmetry with the candidate side is structural, not an omission:
the candidate party to a conversation is the natural person, while the employer
party is the ORGANIZATION, and a candidate-anchored read therefore has no
organization axis to narrow by at all (the discriminated-audience rule of
`person-record-visibility.ts`).

## Decision

**Employer-side thread reads are organization-scoped, and that scope is the
intended sharing boundary — not an unfinished fence.**

- **The read predicate is organization plus ADR-0149, with no participant or
  role narrowing.** Every organization-scoped read — the paged list, the
  status counts, the thread detail a write checks first, the record read and
  the "assigned to you" membership probe — composes one of TWO private scope
  helpers, each carrying `context.organizationId` and its ADR-0149 gate
  together. No read writes its own `threads.organization_id` clause, so none
  can hold the thread scope while omitting the gate beside it — the shape the
  one historical deviation took.
  (Facet fetches still scope their OWN tables, as ADR-0067 requires.)
  `thread_participants` is joined for
  DISPLAY — the actor labels ADR-0069 derives from `participant role × origin` —
  and never as a fence; the join that carries the role must not narrow the row
  set. A staff surface that wants "only my threads" asks for it as a user-chosen
  view filter (the mine pill), never as a visibility rule.
- **The company's voice is the WRITE fence, and reading confers no voice.**
  ADR-0069's seam lets the employer side be written by the chat's routing
  job's assigned staff (owners and interviewers) and by the admins for whom
  that job is visible under ADR-0149 — the agreement's recorder and the
  admins on a chat that never had a job — and refuses everyone else
  `not_thread_staff` with zero rows written (`not_employer_participant` for
  the candidate seat declaring the employer side). Reading a thread the
  organization owns therefore never implies the ability to speak in it: the
  read answers "does this conversation belong to my organization", the write
  answers "am I this job's staff, or an admin who can see it". The staffing
  that gives the voice is the same `job_staff_assignments` rows the one
  narrowing below reads, so sight and voice move together, and the
  `thread_participants` employer row stays a record of the opening (ADR-0142).
  Do not read ADR-0069's write-fence language as a read-side rule.
- **`jobs.assignee_only` is the ONE staff narrowing over threads.** It is put
  to a chat PERIOD BY PERIOD (ADR-0149): a period is the span one topic
  lasted, and its job is the topic's job, or — while the topic is the agreed
  terms (ADR-0229) — the job the chat had as a topic before it: terms agreed
  in a job's chat stay with that job's readers. A period with no such job —
  person-subject, subject-less, or born from a terms-only proposal — rides
  through. The list, the counts and the record read return a thread when the
  viewer reads at least one of its periods, and return of it what was
  written in those periods; a thread none of whose periods they read
  vanishes from all of them alike. Acting on a thread — replying, triage,
  the turn, a message's notification — asks about the CURRENT topic only,
  so a viewer who reads earlier periods alone holds a record and nothing to
  do on it. Searches that must be invisible inside the hiring organization are
  hidden by that flag, at the job — not by a fence on the conversation.
- **No per-thread ACL or sharing setting.** ADR-0149's adjudication ruled out a
  user-group/ACL permission machine in favour of one per-job switch, and that
  ruling extends to threads: a second, thread-shaped sharing vocabulary would
  reintroduce exactly the machine that was declined, and counts, lists, and
  deep links would each have to learn it. Reviving it starts by revising
  ADR-0149, not by adding a fence here.
- **Refusals stay non-oracles.** The detail read answers one indistinguishable
  `null` across every refusal ground — nonexistent id, a real thread of another
  organization, a malformed id, and a thread the viewer reads no period of
  (for the read a write checks first: a thread whose current topic they do
  not read). No caller can tell those grounds apart, so the
  narrowing never becomes an existence oracle for the thing it hides. The
  membership probe meets the same bar with a single `false` across the same four
  grounds, because it composes the same scope helper: a thread whose workstate
  was assigned before the flag was raised answers `false` to a staff member who
  can no longer see the job, in either write order. The predicate is evaluated at
  read time, so no cleanup of the stale `thread_workstates` row is owed at all:
  the row's other consumers now compose the same axis rather than needing one.
  The WRITE seam (`saveThreadWorkstate`) takes the visibility subject beside the
  organization context and folds invisibility into its existing
  `thread_not_found`, so the four grounds stay one indistinguishable refusal on
  the write side too; the row's READERS — the reply-notification forward set,
  the queue's displayed addressees, and the board's aggregate mirror — resolve
  the assignee through one intersection with the job's own assignees, so an
  unreachable assignee is unroutable everywhere at once instead of being hidden
  on one surface and named on another.
- **The sharing scope is stated in the product, not only in code.** The
  assignee-only toggle's own help text tells employers that switching it ON is
  what hides the JOB — lists, counts, and notifications included — from staff
  who are not its assignees. Hiding is the opt-in, which is the same thing as
  telling an employer that the default reaches the whole staff. On the
  other side, no candidate-facing copy promises that a message reaches one named
  person; the promise made to candidates is to the employer as an organization,
  and Stage1 keeps it that way.

**Compensating controls** — what actually bounds the exposure, none of which is
participanthood:

1. **Organization membership and the disclosure gate** (ADR-0067, ADR-0070): a
   person outside the organization is absent from the read, not refused by it,
   and cross-organization is unrepresentable rather than denied.
2. **The tier's permission key** (`messages:view` / `messages:manage`, the EE
   org-RBAC vocabulary of ADR-0091) gates the inbox surfaces for deployments
   that want fewer staff in the inbox at all, and the credential's API scope
   bounds the MCP mirror. These subtract from the org-wide default; they never
   redefine it, and role is never a capability.
3. **`jobs.assignee_only`** (ADR-0149) for the confidential search — on every
   organization-scoped read, through its scope helper, period by period.
4. **The ADR-0069 write seam** — the voice predicate — which keeps read access
   from becoming write access: a staff member may read every chat of a normal
   job and still write only in the chats of the jobs they staff, unless they
   are an admin.

## Alternatives considered

- **Adjudicate it a defect and fence reads by the write fence (mirror the write
  side)** — rejected. It overturns three shipped, explicit design statements
  (this ADR's own premise, the employer inbox read model's module contract, and
  the employer reply seam's stated reason for existing), it makes ADR-0149
  redundant for threads, and it breaks `thread_workstates` as an unassigned
  triage queue — handover, multiple interviewers, and departure all stop
  working. The behavior is also pinned green by an integration test asserting a
  non-participant colleague CAN read.
- **Fold the ruling into ADR-0069 in place** — the in-place rule (AGENTS.md)
  applies when reality drifts from a decision already made. This one was never
  made. ADR-0069's organization-scoped sentence
  describes the generic thread reads, not the employer inbox. A new decision
  gets a new number; ADR-0069 and ADR-0149 gain pointers instead.
- **Promote the EE `messages:view` key to the real fence** — a tier feature
  cannot carry a core domain invariant (the AGPL core must not depend on
  `packages/ee`), and per-person key assignment is subtract-only administration,
  not an answer to "who is party to this conversation".
- **Per-thread ACLs or a sharing setting** — the machine ADR-0149 explicitly
  declined; see the Decision.

## Consequences

- A new employer thread read surface composes organization + the assignee-only
  predicate and stops there. Adding a participant condition to a read is a
  behavior change that must revise this ADR first.
- Staff churn is a membership problem, not a thread problem: removing someone
  from the organization is what removes their reach, and there is no per-thread
  revocation to perform or to forget.
- The employer inbox's viewer argument is an ADR-0149 visibility SUBJECT, not a
  proof of who is asking. Nothing downstream may treat it as authentication, and
  the surfaces that need to know whether the caller may speak read the detail's
  `viewerCanReply` — the write seam's own predicate evaluated for that subject,
  a display fact, never a fence on the read.
- Candidate-side reads keep their participant-anchored shape. The two inboxes
  are deliberately not mirrors, and a future unit must not "restore symmetry"
  by narrowing either one toward the other.
