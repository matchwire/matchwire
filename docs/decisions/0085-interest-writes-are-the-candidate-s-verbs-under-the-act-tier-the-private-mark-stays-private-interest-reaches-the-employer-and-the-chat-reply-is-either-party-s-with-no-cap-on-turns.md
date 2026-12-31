# 0085 — Interest writes are the candidate's verbs under the act tier: Save privately stays private, Express interest reaches the employer, and the chat reply is either party's with no cap on turns

Status: Accepted (2026-07-03)

## Context

This decision puts the interest verbs (ADR-0084) on the product MCP surface for the
candidate's own AI. The verbs split by design into a counterpart-visible
strong verb and structurally private weak verbs: Express interest reaches the
employer (it IS the application), while Save privately is a private mark the
counterpart never sees. An employer can propose one or more published jobs
or terms independent of a job to a candidate the staff member can see
(ADR-0143, ADR-0149). A match or an application from search can make a
candidate visible. The candidate answers each proposed job separately
(ADR-0235). Interest in a job and a proposal for it make interest mutual
in either order. The pair shares one chat (ADR-0142), where both parties
and their AIs can talk. The questions were
what authority each verb needs over MCP, who the recorded actor is, and how
the chat reply is reached.

## Decision

- **Interest verbs are the candidate's, available to the candidate's own AI
  under the act-as-the-person tier (ADR-0073).** The AI uses `express_interest`
  to apply for a job and `pass_match_card` to pass on a matched or proposed
  job. A pass without an open proposal closes only the card and can be undone.
  A pass on a job proposal records `passed` and cannot be undone. The
  company can propose again. For terms independent of a job, the AI uses
  `answer_proposal`. Neither kind of proposal adds a line to decision
  history when the candidate passes. Once interest is mutual, neither
  party can undo it (ADR-0108).
  The AI uses `annotate_interest` for private marks (`saved`, `dismissed`).
  A private mark never changes interest, notifies anyone or reaches the
  company. The schema rejects a strong verb through `annotate_interest`.
- **The application IS Express interest.** There is no separate application verb
  and no path into selection that bypasses mutual: a candidate who sends
  Express interest has applied, and the employer answers with a proposal or not at
  all. Declining a company afterward, or withdrawal after an interview, is
  likewise the candidate's own verb and their AI's.
- **The employer's verb is the proposal**, available to the staff member's
  AI with the staff member's inherited permissions (ADR-0083). The
  employer has no Express interest and attaches no message; a job excluded by the
  candidate's private conditions answers “Cannot propose” with no reason.
- **The actor is the human principal, never the credential.** The tools
  record `getPersonToken(actorPersonId)` as `actorToken`, exactly like the
  web action: `recordInterest` captures the actor verbatim and mutual
  notifications route to the winning event's `actorToken` — a credential
  `viewerToken` in that seat would address deliveries to an agent
  credential instead of a person and fork agent-vs-human semantics
  (ADR-0084). Which client made the write is recorded beside the actor as
  attribution (ADR-0080), not in the actor's seat.
- **Visibility resolves organization-scoped BEFORE the write.** The
  resolver maps `actorPersonId → getPersonToken`, checks the pair person
  (`hasPersonToken`) and the job, and refuses any miss with ONE identical
  stable message (reveals nothing about existence).
- **`save_intent` is a profile write** (ADR-0081): it merges into the same
  `CandidateProfile` through `saveCandidateProfile` under the act tier with
  `subject: required`.
- **The chat reply is either party's, with no cap on turns.** The candidate
  writer (`reply_to_conversation`) and the employer writer
  (`reply_to_candidate`) post into the one chat per candidate–company;
  the candidate's AI and the staff member's AI may each speak first after
  mutual (ADR-0142) and exchange as many turns as they like, terms
  included — matchwire reads nothing, judges nothing, inserts nothing. One
  call is one message. The ref resolves the THREAD (candidate side:
  `getConversationForPerson`, which also proves the sender is its candidate
  participant; employer side: `getEmployerThread` + `getPersonToken`,
  organization-scoped), deliberately NOT the job posting: messaging is
  job-independent (`postMessage` never reads `jobs`), so the person's own
  reply never waits on a job. The employer writer additionally passes
  only while the job the chat is about NOW is published (the
  posting being live is the hiring team's permission); a chat about no
  job — its topic is the agreed terms, or it has no topic (ADR-0229) —
  names nothing to check, so `reply_to_candidate` and the person's own
  `reply_to_conversation` both land there exactly as the web reply box
  does. Each writer is its own side's alone: `reply_to_conversation` is
  registered for the candidate's connection and `reply_to_candidate` for the
  company's (ADR-0171), so neither side's AI can write as the other. A
  nonexistent or garbage thread, another person's, another organization's,
  and an erased candidate participant refuse with ONE identical stable
  message. (`reply_to_scout` was the candidate's
  reply to an employer scout while scouting existed; scouting retired with
  employer-initiated outreach, ADR-0135, and the reply verb survives only
  as history.)
- **Organization-internal triage is the staff member's private working
  state.** `save_thread_workstate` (status New/In progress/Handled + Assignee)
  never surfaces to the candidate, never notifies, and never writes
  capture; it passes under the staff member's inherited permissions like
  every other employer write.

## Alternatives considered

- **The organization credential token as actor** — hijacks the mutual
  notification recipient seat and diverges agent-vs-human observed behavior
  (ADR-0084's identical-semantics consequence).
- **One tool for all interest verbs** — separate tools keep a private
  mark distinct from an application and an answer to a proposal.
- **A turn limit on chat replies.** The parties and their AIs may talk
  freely about terms for as many turns as they need.
- **An employer-side interested verb** — the employer proposes jobs or
  terms. The candidate expresses interest.

## Consequences

- A candidate's AI can mark, apply, answer proposals, and talk in the chat
  end-to-end under the tier the person granted. The person sees which
  client made each move and can revoke its connection.
- No agent can engage a counterpart the person never saw: the counterpart
  only ever appears through matching over registered conditions or through
  the candidate's own Express interest, and the employer never searches.
- The weak/strong split is a visibility contract agents can rely on: a
  `saved` mark reaches nobody; an Express interest reaches the employer.
- The chat belongs to the parties: any number of turns, either AI first, no
  content gate, no summary or draft ever sent by matchwire.
