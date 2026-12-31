# 0069 — Message bodies are erasable content, not capture — one thread seam with notification-in-the-choke-point

Status: Accepted (2026-07-02, revised 2026-07-20, 2026-08-15, 2026-10-14)

## Context

Stage1 needs candidate⇔employer chat — the one chat per candidate–company
that opens at mutual (mutual interest), read from the candidate realm and the
company realm alike. Each realm would otherwise grow its own thread
model — the duplicate structure a shared thread avoids. The ground this composes with is locked: the
append-only, PII-free capture layer where humans appear only as
`subject_token`s (ADR-0064),
enum gates over loose text columns (ADR-0065), the mandatory `DisclosureContext`
on every reader (ADR-0067), and the single notification choke point
`publishNotification` with its render-at-read, no-payload delivery log
(ADR-0068). A chat message is the opposite data class from all of those facts:
user-authored free text, PII-bearing by nature, that erasure (GDPR/APPI,
the identity model) must be able to delete.

## Decision

- **Message bodies are erasable content, deliberately NOT capture.** `threads` /
  `thread_participants` / `messages` take the `subscriptions`/`chunks` posture:
  mutable (no `forbid_mutation()` trigger), real `persons.id` FKs with ON DELETE
  CASCADE (`person_id`, `sender_person_id`) so the `deletePerson` sweep
  removes a person's participanthood and every message they authored — with the
  sweep's code unchanged. The durable, append-only facts of a conversation
  (delivery happened / interest expressed / exposure occurred) already live in
  the capture layer (`notification_deliveries`, `interests`, `impressions`);
  content is the reversible layer on top.
- **One conversation spine, one write choke point.** Both realms' reads of the
  chat share the same three tables; every message write goes through
  `postMessage` (`@matchwire/db`) — UIs and MCP tools never insert
  `messages` rows directly. The choke point
  validates the strict input contract, verifies the sender's VOICE on the
  declared side — the candidate side against the sender's own
  `thread_participants` row, the employer side against the company's voice
  predicate (see the two bullets below) — appends the row, then notifies each
  counterpart through ADR-0068's `publishNotification` with
  `dedupeKey = message:<messageId>` (row-first, at-least-once; retries are
  idempotent). A post-commit publish failure is a non-fatal status
  (`notificationsPublished: false`, following the `recordInterest` pattern),
  never a throw: the committed message stands and the caller re-issues via
  `publishMessageNotifications`, never by re-calling `postMessage` (which would
  post a duplicate). Every message notifies as the additive kind
  `message_received` (subject = the thread — non-gated: the delivery row
  carries no person data; the body renders at read time behind the
  participant check); the `scout_received` kind (subject = the job, as fixed in
  the notification model) stays in the vocabulary with zero issuers — the employer
  send that once opened job-subject threads is retired (ADR-0135), and no
  message opens a chat: mutual does. The company's
  reads (`listEmployerThreadsPage`, `countEmployerThreadsByStatus`,
  `getEmployerThread`, `readEmployerThreadRecord`) take a mandatory
  `DisclosureContext` and are organization-scoped (ADR-0067). The candidate's
  reads (`listConversationsForPerson`, `getConversationForPerson`) take the
  person's id and return only the chats where that person is the candidate,
  across companies (ADR-0070).
  The voice predicate is this ADR's fence on the WRITE only: employer-side
  thread reads carry no participant or staffing narrowing by design, and the
  only staff narrowing their content reads compose is `jobs.assignee_only`
  (ADR-0177, ADR-0149).
- **Who speaks as the company: the routing job's staff and the admins who can
  see it (2026-10-14).** The employer side of a chat is held by the
  assigned staff of the chat's ROUTING job — its owners and interviewers,
  both roles equal — and by every `admin` for whom that job is visible under
  ADR-0149's `jobStaffVisibilitySql`: a normal job is visible to every admin;
  an `assignee_only` job only once every assignee has left (the escheat arm).
  No new judgement exists — the admin's voice is exactly the admin's sight.
  The routing job is the current job topic, or the job the chat LAST had as a
  topic once its topic is the agreed terms (ADR-0229), the same fragment the
  reply decision routes on, so the owner whose turn it is can always answer.
  A chat that never had a job topic (a terms-only proposal) is
  spoken for by the agreement's full-staff recorder and the admins. One SQL
  predicate, `threadEmployerVoiceSql` in the ADR-0149 visibility seam, is
  composed by the message writer, by `recordAgreement` (whoever may reply may
  record, and nobody else) and by the thread detail's `viewerCanReply`, so the
  reply box, the seam and the MCP tool cannot disagree; the refusal is
  `not_thread_staff`, zero rows. The `thread_participants` employer row is a
  RECORD of the staff member seated at the mutual instant (ADR-0142) and takes
  no part in the judgement — nobody moves a seat; staffing the job through
  `saveJobPeople`, ADR-0149's one sharing verb, is what gives and takes the
  voice, so a handover, a second interviewer or a departure needs no
  conversation-shaped verb. Evaluators are nobody here, and so is a
  person-less service credential.
- **Locked vocabulary (stored in rows from day one):** participant roles
  `candidate | employer`; the thread IS the
  candidate–company chat and its topic is a job or the agreed terms —
  `thread_topics` holds the topic history in `(opened_at, id)` order (kind
  `job` with `ref` = the job id, or kind `agreement` with `ref` = the
  `agreements` row the candidate proceeded with, ADR-0229; a ref never an
  FK; one row per mutual or per proceed, written by the seam alone) and the
  thread subject is the copy of the current topic, moved in the same
  transaction (`candidacy` stays the designed Zod-only extension of the
  subject per ADR-0066). The agreement itself is a record of its own
  (`agreements`, ADR-0229) and never a message: the seam posts nothing on
  a record or an answer, and the rooms derive the one history line from the
  topic row. The proposal event line stays the designed additive fact on
  this same spine — no second thread model.
- **`origin` records WHICH HAND wrote the message, never WHOSE NAME it carries
  (2026-07-16).** `messages.origin` (`human | agent`, additive text
  column, NOT NULL DEFAULT `'human'`, no CHECK: the
  column locks, `messageOriginSchema` gates) is a fact about the write path:
  `human` = a person in a web UI, `agent` = an AI acting for that person
  through an MCP tool. The sender's physics is unchanged — `sender_person_id`
  is always the acting person (the human principal, never a credential), and
  `postMessage` stays the single writer with its owner set intact. Origin is
  recorded at write time because a message row carries no reference to
  `api_credentials` (deliberately — messages are erasable content, credentials
  are runtime state) and the path is only knowable in the moment of the write;
  it can never be derived at read time. Read surfaces derive actor labels
  (you / {person's name} / AI agent / {candidate name}'s AI agent) from
  `participant role × origin` — display vocabulary, not stored vocabulary.
- **Every writer DECLARES its side, and the seam proves the declaration
  (2026-08-15).** `postMessage` / `postMessageCore` take
  `senderSide: ThreadParticipantRole` as a MANDATORY third argument — no
  default — and refuse the seat that contradicts it: `not_employer_participant`
  when an employer-side carrier names the thread's candidate (asked before the
  voice predicate, so the candidate seat never speaks for the company even as
  the job's staff), `not_candidate` when a candidate-side carrier names anyone
  but the candidate participant. Both write zero rows, message and delivery
  alike. A seat alone was not enough: side is per-CALL data keyed by
  `threadId`, so no declaration evaluated at composition time (ADR-0171's
  registration loop) can reach it, and the employer web reply action carries no
  tool declaration at all. Nothing upstream of the seam knows which SEAT a named
  principal occupies — the caller's authorization names a person and an OAuth
  tier, never a thread side, and the roster fence only asks about org
  membership — so an employer-side
  carrier could write a message the read surfaces then labelled as the
  candidate's own agent. The argument's mandatoriness is the structural part:
  paired with ADR-0101's standing sweep, which keeps `messages`'s only insert
  inside this one module, a NEW carrier that writes without stating its side
  fails to compile. Side is orthogonal to `origin` and never derived from it:
  `origin` is the hand, side is the seat, and `origin: "agent"` carries zero
  authorization weight.

## Alternatives considered

- **Messages as append-only capture (`forbid_mutation()`)** — bodies contain PII
  and must be deletable for erasure; `forbid_mutation()` would make
  `deletePerson` structurally impossible. The unrecoverable facts are already
  captured by the sibling tables.
- **No-body render-at-read rows (the ADR-0068 delivery pattern)** — a delivery
  renders from a canonical source at read time; a chat message IS its own
  source — there is nothing to re-render from. Row erasability is what makes
  withdrawal retroactive here.
- **Token refs (no FK) for sender/participants** — tokens survive erasure by
  design (ADR-0064), which is exactly wrong for PII-bearing content; rows that
  must die with the person take `persons.id` CASCADE FKs (the `person_link`
  precedent, ADR-0067).
- **Two thread models (one per realm)** — the duplicate structure this
  decision avoids. One shared thread supports both read surfaces.
- **Notification publish left to callers** — both realms would re-implement
  recipient resolution + dedupe; the choke point owns it, mirroring
  `publishNotification`'s own design. Intent capture (`interests`) stays with
  callers — only they know the ranking/surface context (ADR-0068's
  caller-writes-impressions split).

## Consequences

- Erasure stays one code path: `deletePerson` is untouched; the CASCADE FKs are
  the sweep. The counterparty's thread and messages, and both parties' capture
  rows, survive a participant's erasure.
- A message survives only as its capture shadow: after erasure there is no way
  to reconstruct the body — that is the point, and Stage2+ features must not
  quietly copy bodies into append-only tables.
- Stage1 threads are single-organization; cross-organization threads (Stage2) ride
  the same `DisclosureContext` seam as data changes, not code-shape changes.
- Message-level idempotency for retrying callers is deliberately absent in
  Stage1: the notification dedupe key is the idempotent layer; job-side retries
  must be idempotent at their own layer.
