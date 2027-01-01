# 0229 — Agreements are records of their own: the topic kind names what its ref points at, history keeps one derived line, and a seat opens on the agreement

Status: Accepted (2026-09-07, revised 2026-12-27 — either side can end a selection on agreed terms before an interview)

## Context

The product canon (§2, §3 6.) gives the company one move for terms that no
job posting carries: it records "Agreed on terms independent of a job
posting" in the pair's chat, the candidate answers "Proceed with this
agreement" in Decisions, the chat's topic becomes "Agreed terms", and
history records only "This agreement is independent of the terms of any job
posting" — matchwire does not read or judge the discussion. The original
schema could not express that move because the topic vocabulary was `job`
alone (`thread_topics.kind`, its CHECK, `threads.subject_kind`), the
candidate's decision queue had no seat for it, and the only "history" the
rooms derive is the topic-change row.

Three shapes were on the table. A topic row alone (`thread_topics.ref`
nullable, `kind = 'agreement'`) has nowhere to keep the answer-pending
state — the seat is a record awaiting an answer, and it is not yet a topic.
An `interests` verb (`agreed`) rides a `(person, job)` axis the agreement
does not have. A capture stream (two append-only rows, recorded / answered)
would put a fold where one mutable row reads directly, for a fact whose
only mutation is one answer written once.

## Decision

1. **An agreement is a record of its own.** `agreements` (`packages/db`)
   holds `organization_id`, `person_id`, `thread_id`, `origin`,
   `recorded_by_person_id`, `recorded_at`, `answer`, `answered_at` — and
   NO free-text column: the row is the fact that terms were agreed, never
   the terms. It is mutable current state (the `candidacies` posture, not
   capture), written by
   the one seam `packages/db/src/agreements.ts` (`recordAgreement` /
   `answerAgreement` / the clock's `lapseAgreementsOfClosedChats`, ADR-0101
   registered), and at most one row per pair
   awaits an answer (`agreements_open_unique`). That one open record
   (bar a proposal whose recorder is gone, which the next proposal
   re-arms) closes both of the company's ways to put terms to the pair —
   the record in the chat and the terms proposal independent of any job
   posting — to every staff member alike, whether or not the record exists
   for them, so the refusal tells a staff member who cannot read it that
   the pair holds terms awaiting an answer, and nothing more: a gate per
   reader would let one company put two questions of terms to one person,
   and a refusal under another name or a hidden control would answer the
   same one fact. A record whose chat the
   sharing-end clock closes before the person answers lapses in the clock's
   own transaction (`answer = 'lapsed'` at the closure instant, a value the
   person never gives): a closed chat cannot take the proceed, so the
   question would stand unanswerable and keep the pair's one open record
   taken for every later chat. A lapsed record is nobody's question, and
   every reader that serves a record by its value reads it as no record.
   The candidate's erasure, and the close of their candidate account,
   clear the record's candidate reference (`person_id` SET NULL) and leave
   the row: the record is the seat of the selection history kept
   on the agreed terms, which survives the candidate, so the history keeps
   the seat it was recorded on and the same staff read it (ADR-0149). A
   record that names nobody holds the organization, the chat, the
   recorder, the instants and the answer, and every candidate-side read
   keys on `person_id`, so to the candidate side it is no record. Letting
   the record die with the candidate was weighed and refused: the surviving
   history then answered "nobody's seat" to every staff member, the job's
   own people included, and the activity summary's counts shrank on
   erasure while a job seat's do not.
   The premise of a record is the pair's open chat and the recorder's seat
   on its employer side: under the one-chat-per-pair rule (ADR-0142) an open
   chat IS the evidence the pair became mutual, so the seam reads no
   interest fold.
   When the topic is an agreement, the company can record or propose new
   terms once every selection on that agreement has ended. Without a
   candidacy the selection still runs. Check the current agreement under
   the pair lock. Another selection in the same chat can still run.
   A new question and a negative answer both leave the topic alone.
   A pass does not itself prevent a new question. It also cannot establish
   eligibility. If the company starts another interview on the current
   terms while a new question is pending, the candidate can still answer
   that question. After a decline, the company still has to wait for
   selection on the current terms to end.
   Only a fresh yes changes the topic. Keep the earlier answer and outcome.
   For the picker and ledger, choose the newest agreement the reader can
   see before checking whether its selection ended. An end clears the
   standing proposal without revealing an older answer or another chat.

2. **The topic kind names what its ref points at.** `thread_topics.kind`
   is `job | agreement` (`ref` = `jobs.id` or `agreements.id`, a reference
   never an FK), `threads.subject_kind` shares the word with the
   notification subject vocabulary (`agreement`), and the wire topic is a
   discriminated union on `kind` (`threadTopicSchema`), so a reader is told
   which kind of thing the chat is about instead of inferring it from a
   nullable job id. The messaging seam's topic writer is unchanged: it
   writes `(kind, ref)` and knows nothing of either kind.
3. **History keeps one derived line.** A proceed appends one topic row and
   moves the subject copy in the answer's own transaction; the rooms derive
   the sentence from that row (the `agreementReached` event) and the
   decision log reads the `proceed` answer — no message is posted, no row
   is written at the moment of recording, and a decline writes the answer
   and nothing else (no topic move, no notification, no history line). The chat's messages are byte-identical before
   and after the whole exchange.
4. **A seat opens on the agreement.** The candidate's decision queue gains
   the `agreement` kind (one item per record, ref = the record), and the
   interview-slot seat that hangs off a job (`requisitions.job_id`) opens on
   an agreement too: `requisitions.agreement_id` (exactly one of the two per
   seat, `num_nonnulls = 1`; one seat per agreement), the slot proposal's
   topic input (`{ kind: "job" } | { kind: "agreement" }` — the agreement
   topic reads no interest fold, the proceed IS the mutual), the
   confirmation capture's same axis (`interview_confirmations.agreement_id`),
   and the readers' job LEFT JOINs (the calendar facts say "agreed terms"
   where a job title stood) — so the canon's "referring to the topic's job
   or agreed terms, the company proposes slots" holds without a second seat
   model. The seat's company side is one rule (`seatStaffAddressees`): a job
   seat is the job's assignments; an agreement seat's owner set is the
   proceed's forward set (5.) and its interviewer set the interviewers of
   the job the chat was on before the terms, both read over the period the
   answer was given in. Who of the staff the seat exists for is one rule too
   (`readAgreementSeatAs`, ADR-0149): whoever holds the terms and their
   answer on their own page of the agreement's chat — written and answered
   in periods of the chat that reader reads (5.) — and the seat's own staff
   — a staff member's own interview stays theirs. A later turn of the chat
   moves neither, so the seat stays with the staff who saw the terms agreed
   and no turn opens it to anyone else. What lies past the interview runs on the same seat: the
   four capture and ledger tables the stage machine and the verdict verbs
   write (`candidacy_transitions`, `match_outcomes`,
   `candidacy_decision_records`, `match_declines`) and the two request
   ledgers (`material_requests`, `evaluation_requests`) carry the seat's
   own `job_id` / `agreement_id` pair (`num_nonnulls = 1`, the
   `requisitions_seat_check` posture; the FK posture follows each table's
   `job_id`), one writer-side reading (`seatColumns`) spreads it, and the
   machine, the employer's pass/fail, the candidate's continue/withdraw and
   the completion scan's evaluation requests need no job. A reasoned decline
   on the agreement is a record, never a suppression (ADR-0137); a declared
   material ask keeps its job (it is generated from a posting). The typed
   refusal `agreement_seat` is retired; it held that path while the axes
   were job-only. The selection on the terms starts at the `proceed` answer,
   so either side can end it before the first interview proposal too, when
   the seat holds no candidacy yet (2026-12-27 revision): the person
   withdraws from the terms in the chat, and the company passes with a
   reason from the terms' row there. One entrance writes both
   (`endSelection`): it ends the running candidacy, or opens one at
   the answer's instant and ends it in the same transaction, so the history,
   the reason record and the notice to the person are the ones every other
   end writes. A withdrawal sends the company no notice (ADR-0084): staff
   read it as the state on the terms' row of the chat. A candidacy that was
   opened only to be ended puts no "moved into selection" line in the
   person's history, because no interview was ever proposed: the history
   keeps the `proceed` answer and the withdrawal. Terms the person
   withdrew from take no interview proposal again; after the company's pass
   a new proposal opens a new candidacy, as after any pass.
5. **Reading and routing follow the job the chat came from.** A chat whose
   topic is the agreed terms carries no job in its subject copy, so both
   axes read the job the chat LAST had as a topic (`threadRoutingJobSql`).
   Who may read the chat is that job's staff visibility (ADR-0149): the
   visibility gates put their predicate to `threadVisibilityJobSql` — the
   topic's job, or on an agreed-terms chat that last job — so terms agreed
   in the chat of an assignee-only job stay with that job's assignees, and
   with an admin once no assignee remains, exactly as the chat did before
   the person answered. The list, the counts, the detail, the
   assigned-to-you probe, the workstate write and the reply decision move
   together, and an assignee who cannot read the chat is unroutable on it
   as on a job topic (ADR-0177). "Whose turn is it" reads the same job: the
   reply decision's owner leg and the candidate-sent `message_received`
   forward set route on it — the decision on the chat's current topic, the
   notification on the period its message was written in (ADR-0149), which
   are one answer unless the chat turned in between — so the company side
   does not go dark the moment the topic stops being a job. A chat born from a terms-only proposal
   never had a job topic: it has no job to be hidden with and is read by
   the whole staff, and its routing takes one more step: with no
   assignee and no routing job, the reply routes to the staff member who
   recorded the agreement the chat is about now, while they are still full
   staff of the organization (`threadRoutingRecorderSql` for the reply
   decision and its displayed addressee; `message_received` and
   `proposal_requested` read the same rule over the period their line was
   written in). The order is assignee, last job's owners,
   recorder — not the seat's recorder-first order — because the two rules
   answer different questions: the seat asks whose agreement this is, the
   chat asks whose reply this is, and an explicit assignment in /messages
   answers the second first. The step never re-routes: an assigned chat
   and a chat that ever had a job topic read exactly as before, even when
   that assignee is an evaluator or that job has no owner. A recorder who
   left the organization or became an evaluator leaves the reply
   unroutable, as those two dead ends already are; the chat stays readable
   in /messages by everyone who could read it, and assigning it restores
   the first step.

## Alternatives considered

- **A topic row alone (`thread_topics.ref` nullable)** — no seat: the
  record awaiting an answer is not a topic yet, and a pre-chat record (the
  jobless proposal) has no thread to hang on.
- **An `interests` kind `agreed`** — the pair axis is `(person, job)`;
  the agreement has no job by definition.
- **A capture stream (recorded / answered rows)** — a fold for a fact with
  one mutation; the proposal rode the interests fold because that fold
  already existed.
- **A `job_topic`-style kind name (`agreed_terms`)** — one word shared by
  the topic kind, the thread subject and the notification subject
  (`agreement`) keeps three vocabularies from drifting and names the table.
- **Passing an agreed-terms chat through to the whole staff** — the
  subject copy names no job, so the gates could treat the chat as they
  treat a subject-less one. That opens a chat held to an assignee-only
  job's people to every staff member the moment the person answers, the
  messages written while it was hidden included. The agreement is
  independent of the posting's TERMS; who in the company was party to the
  conversation does not change with the topic.

## Consequences

- Notifications: `agreement_recorded` (candidate, subject `agreement`, never
  job-scoped) and `agreement_answered` (staff, subject `thread`; an answer
  is a line of the agreed-terms period, so its event carries no job,
  `job_id` is NULL and no job webhook carries it).
- The conversation tools' topic becomes a union: `list_conversations` /
  `get_conversation` / `get_employer_thread` v3, `list_employer_threads` v2.
- The jobless proposal — terms independent of any job posting, proposed
  with or without an existing chat —
  records with `origin = 'proposal'` and a NULL `thread_id` through the
  seam's `recordProposalTermsCore`, composed by `proposeJobs` in its own
  transaction; the person answers it as the terms row of the company's ONE
  `proposal` decision item (`answerProposal` with the record's id, MCP
  `answer_proposal` with `agreementId`), never as an `agreement` item. An
  interested answer writes `proceed` and, in the same transaction, opens
  the pair's chat through `openThreadCore` with the agreement as its first
  topic or changes the topic of the existing chat. Both paths fill
  `thread_id`. History derives the line from the opening of a new chat or
  from the topic change in an existing chat.
  A pass writes `decline` and nothing else. Its slots use the agreement
  seat as is. A jobless pair has no job before its terms, so the seat's owner set
  ends at the chat's assignee and its interviewer set is empty; the chat's
  reply routing goes from the assignee straight to the recorder of the
  agreement the chat is about (Decision 5).
- The agreement seat's candidacy is read by its seat: the candidate's home
  board, the continue decision and the two candidacy detail readers resolve
  it with null job fields and the agreement's chat as its door, and the
  seat-keyed ledger notifications carry `agreement` beside `job` as a
  subject. The job-keyed consumers drop what they cannot name through one
  narrowing each (the selection and pipeline tool contracts, the pipeline
  page, the job-keyed request pages and the room rail); the job-keyed
  capacity edge and the per-job matching counts do not count its
  confirmation (the organization's month does). Widening those contracts
  and building the seat's house in the chat are follow-ups of their own.
- ADR-0069 (the thread seam's locked vocabulary), ADR-0142 (the mutual
  re-topics rule) and ADR-0108's appendix (the agreement answer's
  compensation) are revised in place to read the topic as job-or-agreement.
