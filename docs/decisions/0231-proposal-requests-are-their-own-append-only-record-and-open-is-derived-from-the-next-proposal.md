# 0231 — Proposal requests are their own append-only record and open is derived from the next proposal

Status: Accepted (2026-09-10)

## Context

The product canon (§3 6.) gives the candidate one move inside the pair's
chat that no job carries: "Please propose another job", which the company
receives as a proposal request. matchwire does not judge (§2): the company is
not made to answer, and there is no "decline" — it proposes, or it does not.
So the request has a single closing event, and that event is a record the
schema already keeps: the company's next proposal to the person, jobs
(`interests`, `job_to_person × offered`) or terms (`agreements`,
`origin = 'proposal'`), both stamped with the caller's clock by `proposeJobs`.

Three homes were on the table. An `interests` weak verb on the candidate's
side rides a `(person, job)` axis the request does not have — a request made
in an agreed-terms chat names no job — and weak verbs notify nobody by
convention. An `agreements` row (`origin = 'request'`) turns the answer-once
current-state table into something that holds a fact with no answer, and
`agreements_open_unique` would make a request and a terms question compete
for the pair's one open slot. A system message in `messages` copies a fact
into the transcript, where the rooms' lines are readings of records.

## Decision

1. **A proposal request is a record of its own.** `proposal_requests`
   (`packages/db`) holds `organization_id`, `person_id`, `thread_id`,
   `requested_at` and nothing else: who asked, from which chat, when. No
   answer column, no closed mark, no free text. The row is append-only by
   its choke — the seam only inserts — and erasable with the candidate
   (`person_id` CASCADE): a `forbid_mutation` trigger would refuse that
   CASCADE, so the table is an erasable current record outside the
   append-only registry rather than taking the `interests`
   posture (trigger-locked capture that survives erasure by token).
2. **"Open" is derived, never written — and derived for its reader.** A
   request is open while its chat is open and the company has made no
   proposal to the person at or after `requested_at`. Writing that state into
   a column would make the proposal writer UPDATE a second table — crossing
   the choke boundary and the append-only posture at once — and would invent
   a fact (a "closed" instant) the records already imply; a column could also
   hold only one answer, and the answer belongs to whoever reads it. The
   candidate's side reads every request and every proposal the company wrote
   to them. A staff reader's answer is made of the rows of their own page of
   the chat and of nothing else (ADR-0149): the requests are the ones
   written in the periods of the chat that reader reads, and what answers a
   request is a proposal row of that page:
   a proposal of a job that reader can see, or a proposal of terms, which
   names no job, written in a period they read. A request or a proposal of a
   period a reader does not read is, to that reader, neither open nor an
   answer. Of the requests that pass for a reader, the earliest is the answer
   — how long that reader's answer has been awaited — so the instant a staff
   reader is shown is always the instant of a request line on their page. The
   candidate's side has at most one (a new request is refused while one is
   open).
3. **One SQL predicate, read by everyone, each stating who reads.** The
   writer's `already_requested` gate, the candidate's room, the employer
   inbox row and room, and the MCP tools all read the same fragment
   (`openProposalRequestSql`), and the reader is an argument none of them can
   leave out. The gate and the candidate's room read as the candidate, so the
   refusal and the candidate's screen cannot disagree; a staff face reads as
   its staff reader and hands the fragment that reader's cut of the chat's
   periods — an argument a staff reader cannot leave out.
   The fragment puts to each request the period test the page's requests
   are read by, and to each proposal the tests the page's proposal rows are
   listed by — one function (`pairProposalRowTestsSql`) that the page's read
   and the fragment both compose, so the mark and the rows under it cannot
   come apart. A request is compared with a proposal on the caller's clock,
   both sides (`requested_at` against `interests.occurred_at` and
   `agreements.recorded_at`): a request and a proposal are separate
   transactions, so no same-transaction boundary problem arises. The
   comparison reads the order of those instants as the order the rows were
   written in, and that holds because the writers of those rows — the
   request, the proposal's job rows and its terms row — read the instant
   their caller did not pass only after they hold the pair lock. Which rows
   are rows of a staff reader's page is read inside the page's own tests, on
   the rows' `created_at` — the database's clock, which each writer, the
   request's included, stamps with the instant the pair lock gave it
   (ADR-0149).
4. **The request is addressed as a reply is, to the members whose page
   lists it.** `proposal_requested` draws its recipients from the reply
   arm's forward set — the chat's full-staff assignee, else the full-staff
   owners of the chat's routing job, else, for a chat that never had a job
   topic, the full-staff recorder of the agreement it is about (ADR-0229
   Decision 5) — through the one forward function the
   candidate-sent `message_received` reads, which reads that set over the
   period the request was written in, not over the chat's topic at the
   publish (ADR-0149); the job the notification names is that period's
   too (ADR-0187). Of that set it reaches the
   members for whom the request is a request line of their own page of the
   chat (Decision 5): a notification, like the mark, is derived from the
   rows its recipient holds (ADR-0149). The answer is read at the publish
   and is not revisited: nothing is sent later for a past request. Reading
   the delivery rows back is the same question asked again at the read,
   answered by the page as it stands then: the delivery log's read toward
   an organization returns a request's rows only to the staff readers whose
   own page lists the request as a line when they read, whoever the rows
   were addressed to (ADR-0149). A
   re-issue after a failed publish reads the forward set — over the same
   period, with assignment and membership as they stand then — and the
   pages as they stand then, and the dedupe key keeps anyone from being rung twice;
   the line's fold reads only rows at or before the request, so — on the
   premise the mark shares, that instants follow the order of writing — no
   request or proposal written after a request makes it a line of a page
   it was not a line of. A request in a chat that routes nowhere, or
   that is a line of no addressee's page, publishes nothing; the inbox row
   and the rooms still carry what each reader holds. The candidate is not
   notified of their own move.
5. **History keeps the request, not its closing — one page at a time.** Both
   rooms render each request line as one event line, closed ones included;
   the proposal that closed it is its own line, and no "closed" line is
   placed. The candidate's page lists every request they made in the chat.
   A staff reader's request lines are folded from the rows of their own page
   (`foldProposalRequestLines`, one function both staff readings of a chat
   and the notification pass through): of the requests written in the
   periods they read, the first is a line, and a later one is a line when a
   proposal row of that page stands between the request before it and
   itself, on the instants Decision 3 compares. A request that is no line
   is nothing on that page — no count, no mark, no trace of the fold. A
   reader of every proposal row keeps every request while those rows keep
   their instants, since a new request is refused while one is open and,
   on Decision 4's premise, the proposal that answered it stands before
   the next. One
   row's instant moves: a proposal of terms whose recorder is gone is
   re-armed in place by the next one (`recordProposalTermsCore`) and stands
   at its new instant on every page that lists it, and the lines follow the
   row — a staff page is never left with two request lines and no proposal
   row between them. The employer's face adds one current-state
   sentence while a request is open; no decision seat opens — the company's
   judgement is whether to propose, and the proposal verb already exists.

## Alternatives considered

- An `interests` weak verb for the candidate's side — rides a job axis the
  request lacks and notifies nobody by convention.
- An `agreements` row with a request origin — a fact without an answer in
  the answer-once table, competing with a terms question for the pair's one
  open row.
- A system message in `messages` — a second record of one fact; the rooms
  read records, they do not store copies.
- `closed_at` / `resolved_by` columns written by the proposal writer — a
  second table under the proposal's transaction and a derived fact stored
  as if it were one.
- A `forbid_mutation` trigger (the `interests` posture) — refused: the
  trigger fires on the erasure CASCADE as on any DELETE, so a trigger-locked
  row cannot die with its person; keeping it would mean a person token
  instead of the FK, and a request that outlives the candidate unlinkably
  while still naming the chat. The choke holds append-only instead.
- A decision seat for the company (a new `EMPLOYER_DECISION_KINDS` kind) —
  the seat machinery (parity tests, home cards, `get_employer_decisions`)
  moves as one; the request is delivered by the inbox row, the face and the
  notification, and a seat stays a separate decision.

## Consequences

- `already_requested` is exactly "the candidate's screen shows the request
  as open": the two cannot drift, because both read the predicate as the
  candidate.
- A proposal made anywhere — the candidate page, the chat, the MCP tool —
  closes the request for the candidate, since the closing is the proposal
  record itself; a staff face shows it closed once a proposal row of its
  reader's page is among those records. A staff member the answer does not
  exist for keeps the mark, and answers it by proposing a job they can see.
- A staff reader's mark never moves on something their page does not show:
  a request written while the chat was on a job they cannot see lights
  nothing for them, and a proposal written then — of a job they can see, or
  of terms — closes nothing for them.
- A staff reader's request lines and `proposal_requested` follow the same
  rows: between two request lines of a staff page there is always a
  proposal row of that page, whatever happens to the rows afterwards, and
  an addressee is rung for a request that is a line of their own page when
  it is published. A member whose mark is still open hears no second ring
  for it; the mark is their notice, and it stays on the instant of the line
  they hold. Once they propose something their page shows, the next request
  of their page is a new line, and rings them while they are an addressee.
- The predicate is a correlated subquery over `interests` and `agreements`;
  the `(organization_id, person_id, requested_at DESC)` index serves the
  probe's ordering read from its far end, and the proposal tables are
  already indexed by pair.
- Withdrawing a request, a deadline, or a company-side "close" would each be
  a new record kind; none exists, and the canon's "does not judge" argues
  against inventing one.
