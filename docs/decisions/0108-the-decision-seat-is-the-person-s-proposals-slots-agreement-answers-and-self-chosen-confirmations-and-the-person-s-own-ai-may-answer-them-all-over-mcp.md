# 0108 — People can authorize their AI to answer decisions within the permissions they grant

Status: Accepted (2026-07-13, revised 2026-07-20, 2026-12-28)

## Context

A candidate is addressed by things that need an answer: an employer's
proposal of jobs or terms independent of a job, an interview slot, the
employer's record of agreed terms in the chat, confirmations the person set up
for themselves, and the consultations matchwire's own rule-based automation
puts to the person about their own side — a search condition hiding nearby
jobs, a profile fact a posting asked for. The candidate experience (the "your decisions" loop
— decide instantly, undo by compensation) needs one seat where those sit,
a rule for who may answer there, and the same seat reachable by the
candidate's own AI with the same meaning. The employer's staff have the
corresponding decisions about interview confirmation and evaluation.
Each person controls their AI on the OAuth authorization screen and in
connection settings (ADR-0080).

## Decision

**The decision seat (Decisions) is the person's, and their own AI may
answer everything in it.**

1. **The seat holds exactly what is addressed to the person.** For a
   candidate: matched and proposed jobs (one card per job, answered with
   Express interest or Pass), proposals of terms independent of a posting
   (one per company), interview slots, the agreement answer
   (“Proceed with this agreement” on the employer's record of terms outside any job),
   the confirmations the person chose for themselves, and the two
   consultations the AI coordinator's rule-based processing addresses to the
   person about their own side — the search-frame consultation (`frame`: one
   condition is hiding nearby jobs; revisit it, lift one job, or set it
   aside) and the profile fact a posting asked for (`fact`: one fact the
   person can add — an empty section, a listed skill's missing proficiency,
   a question nothing in the profile answers — answered by writing it, or
   with “none” / “Later”). Both are derived at read time from the person's
   own records, never a counterpart's item and never an LLM's judgement, and
   they count and queue like every other decision. For a staff
   member: the interview confirmation and the interview evaluation
   (Pass/Fail) after it.
2. **The seat is reachable over MCP with identical meaning.** Each answer
   has a tool the person's own AI can call with the required scope
   (ADR-0073): the answer on a job through `express_interest` or
   `pass_match_card` (ADR-0085), the answer on terms independent of a job
   through `answer_proposal` (ADR-0229),
   the slot answer through `respond_interview_slot`, the agreement answer
   and the post-interview Continue/withdrawal through their verbs, a self-chosen
   confirmation through its dismissal, the frame consultation through
   `save_conditions` / `express_interest` / `dismiss_frame_consultation`,
   and the profile fact through the tools that already own it — read with
   `list_candidate_suggestions`, written with `update_candidate_profile`,
   turned down with `dismiss_suggestion` (none / later). `get_patrol_digest`
   lists every kind under `needs_person` with its seat URL. Listing an item
   gives no permission to answer it. The person
   accepts the terms of service and deletes the account in the web app.
   Neither action appears here.
3. **The answer must belong to the person.** On the screen, authorization is the
   candidate realm's web session (ADR-0098): the action resolves the session
   person's own `subject_token` server-side and the item must be addressed
   to that token. Over MCP the token identifies the person, and the registry
   also checks the tool's scope. For example, answering a job proposal
   needs `intent:write` and answering an interview invitation needs
   `application:write`.
4. **The person answers without giving a reason.** Writers check that
   the item belongs to the caller. A refusal writes nothing and does
   not reveal another person's items. For example, `pass_match_card`
   returns `no_open_card` if the caller has neither an open card nor an
   open proposal for the job. The writer checks for an open proposal
   and records the answer under the same locks (ADR-0235).
5. **Undo depends on what the candidate answered.** Without an open proposal,
   a candidate who passes can reopen the card in its original position.
   With an open job proposal, the pass records `passed` in `interests`.
   The candidate can read it through `list_person_interests`. Passing on
   terms independent of a job records `decline` on the terms instead.
   Neither pass on a proposal adds a line to decision history or sends a
   notification. The candidate cannot undo either answer. A pass by itself does
   not prevent another proposal. The usual eligibility checks still apply
   (ADR-0229). The candidate can still apply for the job later.
   Expressing interest in a proposed job makes interest mutual, which
   neither party can undo. The appendix lists the available actions.
6. **One side's decision never lands in the other's seat.** The employer's
   interview evaluation is the employer's record. The candidate separately
   chooses Continue or Withdraw. When the candidate passes on a job
   proposal, the company sees that it may propose again. A pass on a
   card without a proposal stays private.

## Alternatives considered

- **A `mode` flag multiplexing two authorization models on one verb** —
  conditional authorization is harder to audit than one straight-line rule
  (the item is addressed to the caller's own token, or it is not found).
- **Requiring a typed rationale on the seat** — breaks the inline
  decide-then-undo loop and adds no audit information when the decider is
  the addressee.
- **Keeping some seat items human-UI-only** — deciding as "the human's
  job", like consent. Rejected: consent grant and withdrawal are the
  agent's too; the only screen-only acts are terms consent and account
  deletion.

## Consequences

- Within its grant, an AI follows the same rules as the person to answer
  a proposal, take a slot, accept an agreement or clear a confirmation.
- Each table has one writer under `CHOKE_WRITE_PROTECTION` (ADR-0101).
  The audit stream identifies the client by origin and credential
  (ADR-0080). A pass without a proposal records only the answer and its
  time on the card.

## Appendix — undo by compensation (candidate seat items)

| Seat item (candidate verb)                                       | What the answer executes                             | Compensating verb                                                           | Undo                        |
| ---------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------- |
| Job without a proposal — `express_interest`                      | The candidate applies                                | Withdraw interest before it becomes mutual                                  | yes, until mutual           |
| Card without a proposal — `pass_match_card`                      | Only the card closes                                 | Reopen the card in its original position                                    | yes                         |
| Proposed job — `express_interest`                                | Interest becomes mutual                              | none                                                                        | no                          |
| Proposed job — `pass_match_card`                                 | The writer records `passed` in `interests`           | The company can propose again                                               | no                          |
| Terms independent of a job — `answer_proposal` with `interested` | Interest becomes mutual                              | none                                                                        | no                          |
| Terms independent of a job — `answer_proposal` with `pass`       | The writer records `decline` on the terms            | Another proposal when eligible (ADR-0229)                                   | no                          |
| slot = `respond_interview_slot`                                  | A slot answer is recorded                            | Re-answer / request re-coordination                                         | yes (until confirmed)       |
| agreement =“Proceed with this agreement”(`answer_agreement`)     | The chat's topic becomes the agreed terms (ADR-0229) | withdrawal in the chat's flow — the seat itself is answered once            | no                          |
| agreement =“Do not proceed”(`answer_agreement`)                  | Nothing enters history                               | A later record when eligible (ADR-0229)                                     | no                          |
| continue / withdrawal after the interview                        | Continue keeps the flow open; withdrawal ends it     | none for withdrawal — the flow ends there                                   | Continue yes, withdrawal no |
| self-chosen confirmation                                         | The confirmation is cleared                          | Re-arm it in settings                                                       | yes                         |
| frame consultation (`dismiss_frame_consultation` / exits)        | A cooldown is anchored; the card re-derives after it | none — the card returns by itself                                           | no                          |
| profile fact = written / “none” / “Later”                        | A fact is written, or an answer row is appended      | none — “Later” returns in 7 days, “none” re-asks once the fact stands again | no                          |

Before withdrawal, the screen and the tool description both explain its
consequence. The candidate cannot undo withdrawal.
