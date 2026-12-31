# 0149 — Assignee-only job visibility is one deny-by-default staff predicate with assignee-orphan escheat

Status: Accepted (2026-08-02, revised 2026-08-16, 2026-10-14, 2026-12-03, 2026-12-14, 2026-12-16)

## Context

Some searches must be invisible inside the hiring organization itself — an
executive's successor, an M&A build-out, an RPO engagement walled off from
the client's own staff. The UX-audit adjudication ruled out a
user-group/ACL permission machine and asked for a per-job "assignee-only"
switch on top of the existing per-job staff assignments (ADR-0101), with the
hard requirement that a hidden job disappears **as a set member** — lists,
switcher, board, decision queue, counts, direct URLs, MCP — not merely from
navigation, and that indirect signals (counts that don't add up) cannot
betray it. Job assignments were, until now, declared "a routing hint, never
a permission"; billing must stay un-gated (ADR-0133); the candidate side
must not change at all.

## Decision

`jobs.assignee_only` (boolean, additive) hides a job's existence from every
**staff** face except the job's own assignees:

- **One predicate, choke-internal.** `jobStaffVisibilitySql(viewer)` in
  `packages/db/src/job-visibility.ts` is the ONLY visibility judgment —
  composed inside the `@matchwire/db` read/write chokes (the
  `matchEligibilitySql` grammar, ADR-0136), never a caller flag. Reads take
  a required `JobPostingViewer` — `{ side: "staff", personId }` composes the
  predicate; `CANDIDATE_OR_ENGINE_VIEWER` marks candidate-facing and
  engine-internal paths where the axis structurally does not exist. Because
  every staff count derives from a composed read, sets and numbers agree by
  construction.
- **No role bypass.** `admin` is not a pass condition (role ≠ capability,
  ADR-0091); an unbound service credential (`personId: null`) sees no
  confidential job even under a god-key scope. The predicate's three arms:
  not-confidential, OR viewer is an active-member assignee (three roles
  equal), OR **escheat** — the viewer is an active admin AND no
  active-member assignee remains. Escheat is visibility-only recovery:
  the admin re-staffs the job (`saveJobPeople`), and one active assignee
  hides it again.
- **One toggle writer.** `setJobAssigneeOnly` (in the
  ADR-0082 posting choke module) is the flag's only writer: typed zero-write
  refusals `job_not_found` (nonexistent, cross-organization, and
  invisible-to-actor are one indistinguishable answer), `not_assignee`
  (only the job's own active assignees toggle — escheat admins included in
  the refusal), `no_active_owner` (enabling an owner-less job is stopped
  rather than born into escheat). The toggle is reachable over the employer
  MCP under the connected staff member's own permissions, so both faces meet
  the same three refusals. No version append, no reindex: staff visibility
  is not posting content and never reaches chunks or matching.
- **Assignment is the visibility axis and the voice axis — the two
  exceptions to "hint, never a permission".** `saveJobPeople` is the single
  sharing verb (adding someone to the staff IS the disclosure) and composes
  the ACTOR's own visibility, closing the self-assignment takeover; decision
  routing, org scoping, and the disclosure gate stay unbranched by
  assignment. The same rows decide who may WRITE as the company in a
  candidate's chat: the chat's routing job's assignees, both roles equal, plus
  the admins for whom this predicate holds on that job — `threadEmployerVoiceSql`
  in this seam, composed by the message writer, the agreement recorder and
  the thread detail (ADR-0069). This flag
  is also the ONLY staff narrowing over employer message threads — their
  reads are otherwise organization-wide by design (ADR-0177).
- **A pair formed on a job is that job's fact; what the candidate disclosed
  to the organization is the organization's.** The proposal's premise
  (ADR-0143) — the engine showed the person under one of the organization's
  jobs, the person said Express interest to one, or the organization's proposal
  stands on one — is read as the proposing staff viewer, inside the one
  predicate that defines it: only the jobs that viewer can see count. A
  proposal of a job everyone sees is that job's fact, whoever proposed it
  and whatever job first brought the person in: every staff member who sees
  the job reads it on the person's page as the job's own page shows it, and
  may propose again, after a pass too. A proposal of a job kept
  to its assignees counts for nobody else. What stays readable is what the
  job everyone sees already showed on its own page: a person was proposed
  it whom no formed pair on a job the reader sees explains, so beside the
  proposal row the person's `?job=` selector lists no job. Hiding the
  proposal itself would put the job page and the person's page at odds
  again, so that residue is accepted; the job kept to its assignees is
  named nowhere. The proposal section of a candidate's page, the
  proposal picker, its row for terms independent of any job, and the write
  itself (web and MCP alike) therefore answer a staff member who cannot see
  the job exactly as they answer about a person the organization never met
  — the same empty section, the same one refusal, at the same place in the
  order of refusals. The assignee, and after escheat an admin, are answered
  as before. A real name is the other side of the line: the candidate
  disclosed it to the organization on mutual interest, so every staff member
  who reads the person at all reads them under it whichever job the pair
  became mutual on, and the page adds no sentence beside an empty proposal
  section. Who reads the person's page at all is a separate line: the page
  opens only for a person the organization met on a job the reader can see,
  or proposed such a job (`isPersonSurfacedToStaff`), so a person met on
  the kept job alone is, to a staff member who cannot see it, a person who
  does not exist until a job they see is proposed to them. The
  alternatives weighed — narrowing only the reads (the write would still
  answer), a refusal reason of its own (the name of the reason would
  answer), and narrowing the real name per staff member (one organization
  would hold the same person both anonymous and named, against what the
  candidate agreed to) — each fail one of the two halves. This was measured,
  not read: of the seven steps on the issue, the five on the proposal no
  longer move for a staff member who cannot see the job and the two on the
  name move as before (the record is on the issue).
- **A record made on a job is that job's record, whatever it reaches.** A
  reasoned decline (ADR-0137) recorded on an `assignee_only` job exists only
  for whoever sees the job — the organization-wide kind (`company_unfit`)
  included, although it withholds the person from every job of the
  organization. Its three staff faces are read as the staff viewer, inside
  the decline module: the person's list does not carry it, its release
  answers as the release of an id nothing holds and changes no row, and it
  annotates no re-entry. What the record SUPPRESSES is not narrowed — staff
  visibility never reaches matching — so a staff member who cannot see the
  job may find the person absent from their own jobs with no reason on
  display and no valve to open. That is what keeping a job to its assignees
  buys: the assignee holds the valve, and after escheat an admin does. The
  alternative weighed — keep the organization-wide kind listed and
  releasable for everyone, without its job — tells every staff member that
  a job they cannot see passed this person over. The re-entry annotation
  joined the other two faces on a measurement, not on a reading of the
  code: one of the four kinds of decline reached it (1 of 4; the record is
  on the issue). A decline on the agreed terms (ADR-0229) is its seat's
  record and follows the seat, as the next bullet says.
- **A chat about agreed terms, and the seat those terms open, stay with
  the readers of the period the terms were agreed in.** A chat
  whose topic is the agreed terms (ADR-0229) names no job, and neither does
  the seat those terms open; both are read on the job the chat had as a
  topic before the terms. The chat rides the one thread→job expression of
  this seam (`threadVisibilityJobSql`), so it is read by that job's readers,
  period by period as the next bullet says. The seat exists for whoever
  holds the terms and their answer on their own page of that chat — the
  record written, and the answer given, in periods of the chat they read
  (`agreementOnChatPageSql`, the two instants the chat's agreement line is
  read by) — and for the seat's own staff, read over the period the answer
  was given in: the recorder while still full staff, else the chat's
  assignee if they can see that period's job, else that job's owners, and
  that job's interviewers (`readAgreementSeatAs`). A turn of the chat after
  the terms were agreed therefore moves neither whom the seat exists for
  nor its staff. The keyed selection-record read answers the same `null`
  for anyone else — so every slot write and the calendar file, which read
  the record first, refuse as for a reference nothing holds — and the
  interviewer calendar lists the seat's interview for nobody else. A staff
  member on the seat's staff who reads no period of the chat — the terms'
  recorder after leaving the job's people — keeps their own interview and
  its slot verbs, and is handed no reference to the chat: the record names
  none for them and the calendar file carries no link. A proposal that
  opens the seat, or adds a slot to it, by naming the terms reads the same
  rule before it writes: terms whose seat does not exist for the caller are
  terms nothing holds. A slot proposed from the conversation is also a line
  of the chat, so it is held as well to who may act on the chat as it
  stands (`mayWriteFromAgreementSeatAs`): a caller the seat exists for
  whose chat has since turned to a job they cannot see, and who is not on
  the seat's staff, is answered as for terms nothing holds. The faces that show a pair's
  standing terms — the proposal picker's row for terms independent of any
  job, and the same row in the job page's proposal ledger — read the pair's
  records through the same rule (`latestAgreementSeatByPerson`): the newest
  record whose seat exists for the reader, its chat named only to a reader
  of that chat; a record whose seat does not exist for them is no record,
  so an older one that does exist answers instead. The agreement line of a
  chat reads a record made in ANOTHER chat of the pair the same way, on the
  record's own row and before the newest is chosen
  (`agreementRowSeatVisibleSql`, which answers as the keyed read does): the line of a chat everyone reads does not tell a staff member of
  terms agreed in periods of another chat they do not read, in any state,
  and the seat's staff member who reads no period of that chat is handed
  the record and no reference to its chat. **A record kept on the
  seat follows the seat** (`seatRecordVisibleSql`): an evaluation saved
  there and a request for one still open, the board of an interview's
  evaluations, a decline and its release, and the decisions staff recorded
  there — an interview confirmed, cancelled or proposed again, a stage
  move — exist for whoever the seat exists for. To anyone else each read
  answers what it answered before the record was made — no row, no count,
  no name, no reference, no marker that something was left out — and the
  release of such a decline changes no row, as the release of an id nothing
  holds. A read that lists holds the seat's rule in its `WHERE`
  (`agreementSeatVisibleSql`), ahead of its keyset, its `DISTINCT ON` and
  its bound, and that form answers as the keyed read does. The seat's staff
  member who reads no period of the chat reads the seat's records and is handed no
  reference to the chat there either. The evaluation request ledger keeps
  its own rule — a request is its requester's, its evaluator's and an
  admin's — on a seat as on a job. What the seat sends and what is counted
  of it follow it as well: the full-staff audience of the receipt of an
  answered ask filed on the seat (`material_request_resolved`) is the staff
  the seat exists for (`agreementSeatRecipientSql`, the recipient form of
  the same rule), and
  the activity summary counts the seat's selection records and outcomes
  only for a reader the seat exists for. The candidate's erasure moves
  none of this: the agreement record stays, naming nobody (ADR-0229), and
  the chat and its topic history survive, so the seat's rule gives every
  staff member the answer it gave before the erasure, and the seat's
  surviving selection records and outcomes are read and counted as before
  . Terms agreed while the chat was
  on a job everyone sees, and terms from a proposal that preceded any job
  topic, are the whole staff's, and stay so after the chat turns to an
  assignee-only job; terms agreed while it was on such a job stay its
  readers' after it turns to a job everyone sees; and so do their seats'
  records. The alternatives weighed: the seat names no job, so nothing is
  hidden — that tells every staff member that an interview with this
  person is set, and opens the chat to them the moment the person answers;
  and the seat read on the chat's topic at the read — that lets a turn of
  the chat open terms agreed on an assignee-only job to staff whose page
  of the chat never held them, and take terms agreed where everyone reads
  from staff whose page still holds them.
- **A chat is read period by period.** A candidate and a company hold one
  chat and jobs are its topics (ADR-0142), so one chat can be about a job
  the whole staff sees at one time and about an assignee-only job at
  another. The predicate is put to each PERIOD of the chat — the span one
  topic lasted, read on that topic's job, and a period on the agreed terms
  on the job before it, as in the bullet above — not to the chat as a
  whole. A staff member reads the messages, the topics and the dated rows
  (proposals, proposal requests, the agreement line) of the periods whose
  job they can see, and nothing of the others: no body, no title, no
  reference, no count, and no marker that a period was left out — the chat
  begins, for them, where the first period they read begins. The periods
  are one chat's: a record of the pair made in another chat has none here,
  and the agreement line counts it by its seat's rule (the bullet above).
  What a face
  derives from those rows is derived from the rows its reader has: the mark
  that a candidate's request for another job is open (ADR-0231) is folded
  from the request lines and the proposal rows of that reader's page, and
  the request lines themselves and the notification of a request are folded
  from the same rows. The
  periods have one cut (`threadTopicPeriodsSql`); this seam marks each one
  readable or not for a viewer (`staffThreadPeriodsSql`), and for a chat's last
  period that mark is `threadJobVisibleSql`'s answer. A chat with no
  readable period does not exist for that viewer, as before. The cut reads
  the order of instants as the order of writing, and the writers keep it:
  every writer of a row of a chat — a message, a turn of the topic, the
  chat's birth, an answer to terms, a request for another job, a
  proposal's rows — takes the pair's lock first and stamps what it writes
  with one instant, the database's clock read once after the lock was
  granted (`lockInterestPair`). A row and a turn written in one transaction
  therefore share an instant, and the row is a row of the topic turned to.
  A transaction that turns one chat more than once — one proposal that
  completes the pair on several jobs — moves the instant on before the rows
  of each later turn (`advanceConversationInstant`), so what it writes for a
  job is a row of that job's period and the history is in the order written;
  the proposal that opened the chat stays the opening's fact whole, however
  often it turned it. Rows of different transactions are dated in the order
  their writers held the lock; and no column a page reads as the database's
  time carries a caller's clock or the start of a transaction. Who may ACT
  on a chat is still decided by its current topic alone: the reply, the
  triage, the proposal, the schedule and the agreement, and whose turn a
  message is, all stay on `threadJobVisibleSql` and the voice predicate.
  The notification of a line of a chat — a message, an answer to agreed
  terms, a request for another job — is addressed, and names its job
  (ADR-0187), by the period the line was written in, never by the chat's
  topic when the notification is issued: a message and a request are
  placed by their own stamp with the page's half-open test, an answer by
  the history row that turned the chat to its record, and the forward set
  — the chat's assignee if they can see that period's job, else that job's
  owners, else the recorder of terms no job came before — is read over
  that period, with assignment and membership as they stand at the read.
  A turn of the chat after the line was committed, or a re-issue, therefore
  moves neither who is notified nor the job on the rows; with no turn in
  between the answer is the current topic's, as before. The notice of a
  request for another job starts from those people and reaches the ones
  whose own page lists the request (ADR-0231). A message waiting for a
  reply is a decision only
  for a staff member who reads the period it was written in, so the queue
  never shows a line its reader could not open in the chat; a job's own
  room and its count on the board, which answer whoever opened the job,
  leave out a message written while the chat was on another job that only
  its assignees see. So a staff
  member who reads earlier periods only holds
  a RECORD: the list serves it as closed and unassigned and never moves
  it, every write answers as for a thread that does not exist, and the
  read a write checks first (`getEmployerThread`) does not return it —
  the record has a read of its own (`readEmployerThreadRecord`), in a
  shape that cannot stand in for the other. The contact mark follows the
  same reading (`work-states.ts`): contact made while the chat was on a
  job the viewer sees stays a fact for them. The alternatives weighed:
  hiding and showing the whole chat with its current topic (the rule this
  replaces) takes a chat the staff worked on away from them when its topic
  moves; opening a second chat for an assignee-only job breaks the one
  chat per pair the candidate's side stands on (ADR-0142).
- **No read in the person's form names a staff member to read as.** The
  tools that take a person and serve that person's own records — their
  interest pairs, their selection records and slots, their chats — belong to
  the candidate's connection (ADR-0171). The company reads its side of the
  same records through its own reads, and the rules above are composed in
  those. The person's chats (`conversation-inbox.ts`), pairs
  (`listPersonInterests`) and one selection record's detail
  (`getCandidacyForPerson`) take no viewer at all. The list of their
  selection records and a slot's parent also serve an organization
  (`staffRecordViewer` in `person-record-visibility.ts`); that arm names no
  staff member, so the entrance that uses it reads the record, or the job it
  names, as the acting one before it answers or writes. The person's own
  connection and pages read every record of theirs, those on an
  assignee-only job included. The alternative weighed: an arm of these reads
  that names a staff member and composes the rules above — a second
  company-side form of records the company already reads, with no tool or
  page that calls it.
- **Whom the engine withholds is not narrowed; what a staff member is told
  about it is.** The job page's count of withheld people
  (`countMatchExclusions`, ADR-0136 / ADR-0137) is a staff face, not engine
  internals: it is read as the required staff viewer, composed inside the
  read. Its two reasons that speak of another job — in selection for
  another job, passed over — count only candidacies and declines of jobs
  the viewer can see, the decline through the decline module's own
  predicate; a person withheld only by a job the viewer cannot see is
  counted under a later reason if one holds and otherwise under none, which
  is how a person the content never matched already reads. The assignee,
  and after escheat an admin, read the engine's own numbers. The eligibility
  seam itself still takes no viewer. The alternative weighed — the engine's
  own numbers for everyone — is a count that does not add up for a staff
  member who cannot see the job, which the Context rules out; a line saying
  that more reasons exist would be the same signal in words. This was
  measured, not read (6 of 6 steps; the record is on the issue).
- **Exhaustive reader ledger — recall belongs to the walk, not to the
  detector**. Every module in the sweep's SCOPE — the
  top-level non-test `.ts` files of `packages/db/src`, minus the schema
  definition site, the visibility seam and the ledger itself — appears in
  EXACTLY ONE of
  `JOB_STAFF_VISIBILITY_COVERAGE` (postures: `staff_gated` /
  `candidate_side` / `engine_internal` / `room_scoped` / `machine_thin` /
  `explicit_invitation` / `delegated_axis`) or `JOB_AXIS_ABSENT` (an explicit
  "this module holds no job axis"). A DB-free source sweep fails the PR on a
  module in neither (`unclassified_module`), in both
  (`double_classified`), or on a classification naming a module the walk
  never saw (`stale_entry`) — the CAPTURE_PARTITION_REGISTRY shape (ADR-0114)
  with the partition made TOTAL.
  `referencesJobsAxis` is therefore **falsification only**: it can prove an
  `JOB_AXIS_ABSENT` claim wrong (`contradicted_absence`), and it never
  decides whether a module needs classifying. That is the whole point of the
  revision. While the detector carried recall, teaching it one more spelling
  newly EXPOSED modules and dragged their rows into the same PR — three
  times running, and a fourth spelling was always waiting, since
  `packages/db/src` holds 64 distinct `<table>.job{Id,_id}` spellings alone.
  Widening the detector is now a pure improvement that cannot produce a
  single new unclassified module.
  **Anti-vacuity is the partition itself**, not an empty-diff assertion: an
  emptied walk turns every classification into a `stale_entry` and an
  emptied ledger turns every swept module into an `unclassified_module`, so
  neither side can be quietly emptied — a strictly stronger shape than the
  `toEqual([])` verdict it replaces. Because that totality is over the SCOPE
  rather than over the walk's raw output, the lists that define the scope
  carry their own identity pins — the excluded filenames and the set of
  subdirectories (`scripts/`, `testing/`) — so a NEW subdirectory is red
  rather than a silent escape hatch where a module reading `jobs` directly
  needs no row at all. Floor pins on the swept set and on `JOB_AXIS_ABSENT`,
  plus identity pins on the posture vocabulary, the gating subset and the
  detector's spellings (their `direct`/`ref` reach included), keep the rest
  honest.
  One deliberate narrowing came with the change: `stale_entry` now means
  "a classification naming a module the walk never saw", where it used to
  also mean "a ledger row whose module stopped matching the detector". The
  old meaning cannot be kept without putting recall back on the detector —
  it would fire on exactly the modules that hold the axis in a spelling the
  detector does not know, which is the situation this revision exists to
  tolerate. The cost is that a module refactored OUT of the axis keeps its
  row until a human moves it.
- **A posture is a requirement, and a shortfall is declared, not implied.**
  Where a module does not meet its posture today, its row carries a
  `knownGap` naming the closing issue and what specifically falls short, and
  the sweep pins the gap set by IDENTITY — adding a third gap quietly and
  deleting one without doing the repair are both red. This is what keeps the
  ledger from acquiring rows that assert coverage a module does not have.
- **`delegated_axis` is machine-checked, not prose.** A module that holds a
  job ref but composes no job read of its own declares the ledger keys that
  produce its staff-facing sets in a structured `delegatesTo`. BOTH halves of
  that claim are checked. The first — "composes no job read of its own" — is
  the detector's `direct` spellings run against the module's own body:
  holding a ref is exactly what these modules do, but reaching the table or
  the seam contradicts them (`contradicted_delegation`). The second is the
  delegation itself: each delegate must be imported by the module (a name
  that merely resolves is not a relation) and must
  resolve to a row here, whose posture is a gating one (`staff_gated` /
  `room_scoped` — never `candidate_side`/`engine_internal`, a category
  error, and never another `delegated_axis`, which would let a ring of
  modules each point at the next while nobody gates), and which carries no
  `knownGap` of its own — otherwise a known shortfall would launder through
  the delegation and read as covered on both rows at once.
  **Known limit:** the ledger is file-granular while the property is
  function-granular, so a row can be true of a module and false of one
  function inside it. Those exceptions are named in the rationale rather
  than left to sound plausible; making the ledger function-granular is
  deferred.
- **Non-interference pins.** The market axis stays `published_at` alone: a
  published confidential job is indistinguishable from any published job in
  the candidate's job search, recommendation, Express interest, and candidacy.
  Matching, reindex, and usage/billing capture never consult the flag — a
  confidential job's mutual interest and confirmed interview still count (ADR-0133 integrity;
  the admin billing ledger is org-level financial accounting, adjudicated
  outside the work-surface hiding). Evaluation requests are the
  explicit-invitation
  exception: evaluators cannot be assignees, so the request itself is the
  disclosure act — filing one requires the REQUESTER to see the job, and
  the title then resolves on the request's own rows. The request ledger
  keeps its pre-existing requester/evaluator/admin read rule: an admin can
  open a request that anchors a confidential job, but only after one of
  the job's own assignees deliberately filed it — the reach of the
  disclosure act, not a standing peephole (the job itself stays hidden).
  The evaluator the request names may also ASK through it: a résumé request
  to a candidate of the request is filed by the evaluator while the request
  stands, on a job they cannot otherwise see — the assignee who asked them
  to judge the candidate gave them the candidate to read, and what they ask
  for is what they need to judge. The candidate is notified as for any ask,
  and the answer reaches the evaluator who asked — a delivery about a job
  that evaluator already learned from the request. Like every act on a
  request, the ask belongs to the staff member it names, so a key bound to
  nobody files it for the evaluator it names, as it saves that evaluator's
  answer. The admin's read stays a read: an admin who is neither an assignee
  nor that evaluator files nothing on the job, and is told the requester can
  ask while the requester still sees the job. Unlike the chat, where the
  company's voice stays with the assignees, this ask has one fixed sentence
  and one subject, so it carries nothing of the job the request did not
  already disclose. The alternative weighed — the ask stays with the
  assignees, and the evaluator reads a line naming who can ask — leaves the
  person asked to judge without the document, behind a round trip through
  the requester.
  The decision detail shows the same request as a decision and reads it by
  the same rule: its evaluator, and among full staff its requester, an
  admin, or a member the job is visible to — on a confidential job, nobody
  else.

## Alternatives considered

- **Admin always sees (role bypass)** — collapses the core uses (successor,
  M&A, RPO) into "visible to assignees + every admin"; rejected. Escheat
  keeps the recovery path without a standing peephole.
- **EE RBAC permission key** — its evaluation rule passes admins
  unconditionally, contradicting the point; keys are also subtract-only
  vocabulary the decision verbs deliberately stay out of (ADR-0091).
- **Per-screen/loader filters** — the adjudication explicitly ruled
  navigation-hiding insufficient; N enforcement points drift.
- **Postgres RLS** — the mechanism is removed and swept absent (ADR-0070).
- **Mask the content, show the existence** — the ruling is existence
  concealment; the §7 mask grammar is for visible-but-withheld objects.
- **Guard the last assignee's removal (`removeOrgMember`)** — the guard's
  error message would leak "this member holds hidden jobs" to the remover;
  escheat achieves the same safety with no removal-path change.
- **Auto-clear the flag when the last assignee leaves** — fails toward
  broadcast (a secret silently becoming public); escheat fails toward
  continued concealment with an admin-only door.
- **Send a job's endpoint every row its fire point delivered** — the
  endpoint's readers are every reader of the job, so a row the delivery log
  withholds from some of them would reach them through the endpoint. A
  machine face wider than the screen is the peephole this predicate exists
  to close.
- **Let the sender restate the predicate** — the commercial edition's
  channel would hold a copy of the log's rules, and the copy drifts each
  time the rules move. The public read answers for the whole set of
  readers instead.
- **Ask only the reader bound to no person** — it looks like the narrowest
  reader, but the rules of a page of a chat are written per reader, and
  nothing in them promises that the reader who sees the fewest jobs is
  served the fewest rows. Asking one reader would make the endpoint rest on
  that unwritten promise, so the read asks every reader.

## Consequences

- Staff-facing job reads carry a viewer axis; new staff surfaces must
  compose the predicate (the coverage sweep makes forgetting unmergeable)
  and new `jobs` readers must classify themselves.
- Non-assignee direct references resolve not-found-equivalent (`null` →
  the routes' existing redirect/404 arms; MCP `not_found` envelope; write
  prologues throw the missing-job error), so no surface becomes an
  existence oracle.
- A duplicated confidential job inherits the flag through the toggle verb
  right after its staff copy lands; the copy's create→flag window is
  accepted pre-launch and fails loudly rather than landing a visible copy.
- Notification fan-out for confidential jobs intersects recipients with
  the job's active assignees at the fire points (`material_request_resolved`,
  `message_received`; `new_candidate` left this list when the
  application door retired) —
  an empty intersection means no delivery at all, and never a fallback to a
  wider audience. The answer to an ask a staff member filed is no fan-out:
  it goes to that staff member alone — who saw the job, or was asked to
  evaluate on it — and the intersection narrows the audience of an ask
  nobody stands behind. The first two branch on the flag in JS beside a job row
  they already hold; `message_received` resolves ONE recipient per thread,
  so its intersection lives in the shared thread-assignee resolution
  instead — which is also what the decision queue displays and what the job
  board's `unroutableCount` mirrors, so all three move together rather than
  disagreeing about who is on the hook. The notification reads that
  resolution over the period its message was written in, the queue and the
  count over the chat as it stands, so the three are one answer whenever the
  chat has not turned since the message.
  Deliveries are per-recipient across every channel, so the machine
  channel starts from the same audience (a webhook event about a hidden
  job's candidacy would itself be an existence signal to the
  non-assignee admins who configure endpoints). An API read or a webhook
  that hands a person more than the screen shows them would reopen, through
  a machine face, the existence signal this predicate closes on the screen;
  the rule that forbids it is in `docs/domain-conventions.md` §Authority. A
  job's endpoint has no single reader, because every staff member who reads
  the job reads what the endpoint receives. A delivery row therefore reaches
  the job's endpoint only when the delivery log below serves that row to
  every reader of the job: each admin or member the job is visible to, and
  the reader bound to no person when the job is not kept to its assignees.
  `notificationDeliveryServedToEveryJobReader` answers that question by
  asking the log's own predicate once per reader, so the sender never
  restates the predicate. The case this decides is a request for another
  job that only the assignee's page of the chat lists as a line, because a
  proposal of a hidden job, or one made while the chat was on a hidden job,
  came between it and the request before it. Its in-app rows still reach
  the addressees whose page lists it, and its webhook rows reach no endpoint. Thin id-only events
  keep flowing for every row the log serves to every reader of the job.
  The fire point decides who a delivery is SENT to; who may READ the
  delivery rows back is a second question, answered by the staff predicate. The
  delivery log's read toward an organization (`listNotificationDeliveriesPage`,
  the employer arm of the `list_notification_deliveries` tool) returns the
  organization's rows whoever they were addressed to, so it takes the staff
  reader beside the organization and keeps the rows whose record exists for
  that reader: a row with a job when the reader can see the job, a row about
  a chat when the line it is about is a line of the reader's own page of
  that chat: a message written in a period the reader reads, an answer to
  agreed terms whose record and whose answer both fall in periods the reader
  reads, a request for another job that is a request line of that page
  (ADR-0231). The row's key names the line, the line is read on its own
  stamp, and a row of those kinds whose key names no line of the chat is
  returned to nobody; a row about a chat of any other kind is read on its
  own instant — a
  row about agreed terms or a selection record on their seat when that seat
  exists for the reader. A row carries no content, and a row about a job only
  its assignees see is still the job's existence, its record's id and the
  instant something happened to it. A row that names the organization and no
  job — a proposal's notification, the notification that materials opened —
  is still about one seat, so its fire point hands that seat over, the row
  keeps it, and the row is returned when the seat is one the reader has: the
  job when the reader can see it, the agreed terms when their seat exists for
  the reader. A proposal is one row however many jobs it carries, and its seat
  is the record its idempotency key points at — the first job awaiting an
  answer, or the terms record when the terms wait alone. A proposal whose
  first waiting job is one only its assignees see is therefore withheld from
  a reader who cannot see that job even when the same proposal carries a job
  they can: the row's key holds that hidden job's record id, and returning
  the row would hand it over. This is the one place a row about a job the
  reader can see is not returned; the proposal itself still shows on that
  reader's own pages, job by job. The other way round, a proposal whose first
  waiting job everyone sees is returned to everyone, since neither the row
  nor its key names the hidden job. A row of these two kinds that names no
  seat is returned to nobody on this read; its recipient still reads it as
  their own. A row about a webhook endpoint that stopped follows the same
  seat: it carries the endpoint's id and the instant, and a job's endpoint
  is as visible as its job (ADR-0187), so the fire point hands the job over
  as the seat and the row is returned to the readers who can see that job. A
  row about an endpoint that names no seat is returned to nobody on this
  read — a person's own endpoint belongs to no job, is that person's
  setting alone and names none, and nothing on such a row says whose the
  endpoint is; its recipient still reads it as their own. A credential bound to no staff member
  reads as nobody, whatever its scopes: an integration that follows such a
  job's events polls with a credential bound to one of the job's assignees.
  The read holds no arm for an evaluator invited onto such a job: the
  evaluator seat is refused at the tool, and the mail that reaches them is
  the fire point's.
- The billing usage ledger keeps confidential job titles visible to the
  org's billing admins (usage integrity outranks concealment there);
  revisit only if a real deployment objects.
