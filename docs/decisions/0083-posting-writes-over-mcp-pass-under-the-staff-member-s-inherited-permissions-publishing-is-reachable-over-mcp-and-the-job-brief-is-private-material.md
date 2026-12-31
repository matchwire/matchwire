# 0083 — Posting writes over MCP pass under the staff member's inherited permissions; publishing is reachable over MCP and the job brief is private material

Status: Accepted (2026-07-03, revised 2026-12-24, revised 2026-12-29)

## Context

The employer's posting writes — `create/update/publish/unpublish_job_posting`
— and the selection-pipeline writes that operate a job's candidacies
(`transition_candidacy`, `propose/confirm/cancel_interview_slot`,
`transition_requisition`, `convert_candidacy`) reach MCP for the staff
member's own AI. Publication is the legally binding act (Employment Security Act Article 5-3)
and passes a pure statutory gate (docs/decisions/0082); a draft is
structurally invisible until publish (zero `chunks`, so matching never sees
it). The private job brief (`save_job_brief`) sits beside the public
posting. The question was what authority each of these writes needs when the
caller is a connected AI rather than a staff member at the screen, and
whether the legal weight of publication calls for a checkpoint of its own.

## Decision

**A posting write over MCP passes under the permissions of the staff member
whose AI is calling.** The employer's connected AI inherits the staff
member's own permissions: employer OAuth tokens are person-bound (ADR-0175
R4), the tier the staff member chose at authorization is the whole grant,
and the tool's category (`posting`, `pipeline`, `brief`) × write verb is
what the registry checks (ADR-0073, ADR-0105). No administrator configures a
separate agent scope. Pipeline writes also require a published job.
Posting writes can apply to drafts.

- `create_job_posting`, `update_job_posting`, `publish_job_posting`, and
  `unpublish_job_posting` are one class. Publishing is reachable over MCP
  with the same meaning as the publish button: the statutory field check
  (docs/decisions/0082) runs on every face, so a job goes live only when it
  is complete, whoever pressed. Creation carries no special marker — a
  draft is invisible until publish, and that is a fact about visibility,
  not about authority.
- **A job created over MCP is owned by the staff member whose AI created
  it.** `create_job_posting` seats that staff member as the job's only
  owner in the transaction that creates the job, as the web form seats the
  creator. A job's owners are the staff members whom matchwire notifies
  about the job, so a job with no owner leaves the candidate's later moves
  unannounced. If the staff member left the team or took the evaluator
  seat between the seat check and the write, the tool refuses with that
  check's own reason and creates nothing. A connection bound to no person
  creates the job without an owner.
- **Publication seats an owner on a job that has nobody.** When a staff
  member publishes a job that has no assignment at all, on either face,
  the publishing transaction makes that staff member its owner. The seat
  applies only to an admin or member and never to a job kept to its
  assignees, where a seat would disclose the job. It never refuses the
  publication. A migration gave the jobs that already had nobody the
  publisher on record in the same way.
- The pipeline writes are the same class: operating a job's candidacies
  (stage moves, interview-slot state, seat control, conversion) is the
  staff member's ordinary work, and their AI does it with their
  permissions, while the job is published (the next point). Each write
  resolves its candidacy/slot/job organization-scoped BEFORE writing (the
  slot tools take the `{candidacyId, slotId}` pair and check membership in
  the candidacy's own slots); an invisible or cross-organization id refuses
  with the read path's stable message (no existence oracle).
- **A connected AI runs a job's selections, and acts toward candidates on
  that job, only while the job is published.** Publishing a job is the
  hiring team's decision to delegate this work to their AI. Unpublishing
  the job ends the delegation. The page of the job's brief tells the staff member the same:
  pipeline operations are delegated once the job is published. The registry
  checks the rule on an employer credential, after the credential's own
  checks and before the handler runs: the job that the call acts on must be
  published in the caller's organization. Otherwise the call is refused as
  `job_not_published`. The code is `refused` and not `forbidden`, because
  the state of the job stands in the way and not the caller's authority
  (ADR-0105).
  - **Writes that need a published job.** These are the moves of a selection
    (`transition_candidacy`, `convert_candidacy`,
    `record_interview_verdict`), the seat that a selection fills
    (`transition_requisition`), the interview slots
    (`propose/confirm/cancel_interview_slot`,
    `propose_conversation_interview_slot`), the chat reply
    (`reply_to_candidate`), the requests to a candidate (`request_material`,
    `request_evaluation_resume`) and the company's decline of a candidate's
    interest (`express_interest`). Each one declares the rule as
    `publishedJob` in its tool definition, and
    `packages/mcp/src/description-guidance.test.ts` pins which tools do.
  - **Calls that name no job.** A selection on the agreed terms belongs to
    no job (ADR-0229), and a chat can have the agreed terms or nothing as
    its topic. There is no job to check, so the rule stops neither a move or
    a slot in such a selection nor a reply in such a chat.
  - **Writes without this check.** A draft has to be written before it can
    be published, and publishing is the decision itself, so the posting
    writes cannot wait for it. The brief, the job's conditions, the company
    profile, the talent pool and the team's own notes, marks and evaluations
    are the organization's own material and act toward no candidate.
    `record_agreement` does reach a candidate, but the terms it records are
    independent of any job. `propose_jobs` also reaches a candidate, and one
    call can carry several jobs, or terms with no job. Its own writer checks
    each job and answers an unpublished one as not found. The writers behind
    `grant_job_external_publication` and `pass_matched_candidate` check the
    job themselves too: only a published job can be listed on the internet,
    and only a published job has matched candidates to pass on.
  - **The rule binds the AI and not the staff member.** After a job is
    unpublished, a staff member can still run its selections and answer its
    chats on the screen.
- **`save_job_brief` writes private material.** The brief is what the staff
  member and their own AI read about the job — context for the AI's own
  conversations in the chat and its own judgment. Matching never reads it:
  matching runs on the conditions the employer registered in the structured
  shape (the same shape as the candidate's private conditions), never on
  job text. What matchwire's LLM reads out of the brief is one staff-facing
  summary lane — the criteria checklist it reads out of the job's effective
  brief and the per-pair fit report it writes against that list (canon §4:
  a display that carries a verdict word is a summary). Only the
  organization's staff read them; they are never sent to the candidate and
  never feed ranking, exclusion, notification, or any act toward the other
  party. The brief's credential category stays its own `brief` (NOT
  `posting`): the disclosure boundary is per house, and a key
  minted for posting maintenance does not read the house's private notes.
- Visibility resolves before every write: the posting, candidacy, slot, or
  brief must be the caller's organization's, and a miss is the read path's
  refusal.

## Alternatives considered

- **An administrator-configured agent scope** — the organization's admin
  deciding separately what a member's AI may do. Rejected: the AI acts as
  the member; the member's permissions are the ceiling and the floor, and
  an admin who wants less gives the member less.
- **Keeping publication human-UI-only** — the legally binding act reserved
  for the screen. Rejected: the statutory gate, not the face, is what makes
  a publication lawful; a complete posting is publishable from either face,
  and an incomplete one from neither.
- **Deciding who is shown, ranked or excluded from criteria derived from
  the brief** — letting what matchwire's LLM reads out of the private brief
  drive matching. Rejected: who is shown to whom is decided by registered
  structured conditions alone. The criteria checklist read out of the brief
  and the fit reports do exist, on the far side of that line, as a summary the staff
  read; the standing source walk in `@matchwire/db`
  (`matching-reads-registered-conditions.test.ts`) keeps that lane out of
  the matching path.
- **Seating the creator from the tool with a second write** — create the
  job, then save its people, as the web form does. Rejected over MCP: an
  error between the two writes leaves a job with nobody, and an AI that
  retries makes a second draft.
- **Addressing the administrators when a job has nobody** — rejected: it
  changes the one recipient rule that the decision queue, the inbox and the
  notifications share, and the two faces would still create different jobs.
- **Gating reads** — Stage1 reads are open per organization, and postings
  are the organization's own employer data.

## Consequences

- A staff member's AI can draft, edit, publish, and unpublish jobs, operate
  the pipeline, and keep the brief current with the permissions the member
  has on the screen. One difference is a job that is not published:
  the member can go on with its selections and chats on the screen, and
  their AI cannot. The member sees every write attributed to their client
  (ADR-0080).
- A job has the same owner whether the staff member created it on the
  screen or through their AI, so what a candidate does on it reaches a
  staff member as a notification on either path.
- Consent verbs — a share request, its answer, the withdrawal of a
  disclosure — have MCP faces with the same meaning as their screens
  (parity); nothing in the employer domain is screen-only.
- The statutory publish gate (docs/decisions/0082) is the one checkpoint on
  going live, and it is a property of the posting, not of the caller.
- Every write passes the same tier check. The published-job rule stands
  in the definition of each tool
  that the registry holds to it. What else differs between writes is
  counterpart visibility (a draft, a brief, a talent-pool note, a thread
  workstate are the organization's private working state; a publish and a
  proposal reach candidates), and each domain's ADR states its own.
