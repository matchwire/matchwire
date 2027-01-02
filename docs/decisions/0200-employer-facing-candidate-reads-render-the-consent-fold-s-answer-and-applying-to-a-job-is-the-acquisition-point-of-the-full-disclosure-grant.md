# 0200 — Employer-facing candidate reads render the consent fold's answer and Express interest is the acquisition point of the full-disclosure grant

Status: Accepted (2026-08-28; revised 2026-09-02 — Express interest stays the acquisition point, but the grant's persistence is purpose-bound to the selection relationship plus grace — the sharing-end clock closes it, and its clock-written withdrawal re-arms the seam for a new epoch; revised 2026-09-03 — acceptance requires full identity disclosure, and confirmation copy reads the record before the policy)

## Context

The privacy policy promises staged disclosure: what an employer first sees of
a candidate is anonymous, and the name opens only through the person's own
act. The vocabulary and machinery existed (ADR-0067's `none < anonymous <
full`, the append-only consent stream, `resolveConsentState`, `canDisclose`,
the `basics`-omitted anonymous profile), but employer-facing read surfaces
denormalized `persons.name` and the whole document unconditionally — the gate
had writers and no readers. The maintainer ruling (2026-08-27) was to fix the
implementation, not the document.

## Decision

Two halves of one boundary:

- **Reads render the fold, uniformly.** Every employer-credential read of a
  candidate's identity resolves the viewing organization's consent fold and
  renders its answer: `basics` (name, contacts, avatar seat) appear only
  under an active `full` grant; otherwise the surface renders the anonymous
  arm, whose type has no `basics` seat (ADR-0158's pattern), labeled by a
  stable pseudonymous handle derived from the person id. There is no
  per-surface exception table: surfaces that show full identity in practice
  (a pipeline, a decision queue) do so because a Express interest wrote a grant,
  not because the surface is special — so a withdrawal, winning the
  append-only fold, returns every surface of that organization to the
  anonymous projection. The full-identity question still flows through the
  ONE gate `canDisclose`, with the constant owner seat `PERSON_RECORD_OWNER`
  standing for "a person belongs to no organization" (ADR-0070) so the
  same-organization arm can never fire for person data. The anonymous FLOOR
  (rather than `none`) is the read surfaces' own precondition: the ADR-0134
  lists admit a person only out of matching or the person's own Express interest,
  and staged disclosure only works if an employer can judge an
  anonymous card at all. Reads write nothing — the grant row is the
  demonstrable record and a render is a projection, not a crossing;
  `disclosure_events` stays with its registered writers.

  The uniform rule reaches the match result's `candidate` seat. In
  job→persons an employer credential reads each result's seat, so the seat
  carries the fold's answer: intent-stripped canonical under the
  organization's active full grant, the basics-omitted intent-stripped
  anonymous projection otherwise — the same answer the rows of the ADR-0134
  lists (`list_matched_candidates`, the interest lists) carry. No MCP read
  lets an employer take any person's id and read that person's whole
  document: the one that does, `get_candidate_profile`, is the candidate's
  own (ADR-0171). In person→jobs the seat carries the SOURCE person, and
  only the person's own credential asks that direction, over MCP (`match`'s
  `personId`, `recommend_jobs`) and over the EE edition's REST mirror
  `POST /v1/matches` alike (ADR-0171). That seat is therefore the person's
  own raw document, as in the web session's self pickup (a self read,
  ADR-0117). This direction's rationale/explanation — the AI coordinator's
  mechanical comparison display, item by item, never a recommendation —
  quote the counterpart JOB's published posting text, never the person's own
  document; unlike job→persons, nothing in them turns on the fold — the
  asymmetry is the quoted document's ownership, not a per-surface exception.

  The uniform rule reaches the model-written summary too (2026-09-10
  revision). The employer-side fit judgment (`job_fit_reports`, the
  staff's own summary under the 2026-09-05 ruling) builds its profile
  materials from the fold's answer for the judging organization — the
  `basics`-omitted anonymous arm unless a `full` grant is active — so a
  withheld headline or summary can never become an evidence sentence a staff
  member reads; the stored report is stamped with the stage it was judged at
  and its input digest carries that stage. The READ withholds a report judged
  at `full` (rendering the pending face) while the organization's fold
  currently answers `anonymous`, so a withdrawal closes the summary with
  every other surface, and every append to the pair's consent stream — the
  person's own grant or withdrawal, the milestone seam's grant, the
  sharing-end closure — re-judges the pair's jobs in the same transaction
  through the existing `agent:job_fit_rejudge` task. Rows stamped before
  this revision judged the raw document and read as `full`; the digest
  change re-judges them under the daily ceilings, no backfill.

- **The name opens at the instant a pair reaches the stage the person's own
  standing policy names** (2026-08-30 revision — this replaces the
  original ruling's mutual exclusion). The person holds ONE identity
  disclosure policy — the material policy enum verbatim
  (`private`/`on_match`/`on_scheduling`/`on_interview_passed`, ADR-0159's
  ladder; no new level, no new basis) — as an append-only `policy_set` stream
  (`disclosure_policy_records`, latest-wins fold, subject-keyed so
  contact rows join the same engine). The default is `on_match` — mutual interest: the
  name opens once the person's Express interest and the employer's proposal have both
  arrived, in either order, which is what the person's own screen promises
  where they say Express interest (the job page's `search:job.interestedConsequenceMutualOpens`)
  and the approved mock always said — the never-granting mutual
  arm was the bug, not the promise. Express interest is the person's one move and the
  act that acquires the grant: its confirmation — sent to a job from search,
  or given as the answer to a proposal — names the disclosure on the person's
  own screen, and the person's agent sending it over MCP acts under the same
  policy the person set, so an employer act alone still never opens a name
  the person was not told about.

  The write point is the ONE milestone auto-open seam
  (`recordMaterialAutoOpens` → `recordIdentityAutoOpen`): at each pair-stage
  transaction the seam folds the policy and, when the reach satisfies it AND
  the pair's consent stream is ARMED — empty, or its latest event is a
  clock-written withdrawal (`end_trigger` set, the 2026-09-02
  revision: a post-grace reunion is a new epoch and starts as one) —
  appends the single `granted`/`full`/`consent` row — `grant_trigger` names
  the reach for the person's record rail. That one armed condition is both
  idempotence and the non-overwrite posture (a standing withdrawal the person
  wrote — or any explicit narrower grant — is never overwritten by
  automation; reopening is the person's own act alone). The grant's
  PERSISTENCE is purpose-bound: it lives while the selection
  relationship does, plus `SHARING_END_GRACE_DAYS` — then the sharing-end
  clock appends the closing withdrawal in the same stream. **The policy never acts retroactively**: the setter appends its
  stream row and writes nothing else, so loosening a policy opens nothing
  toward already-reached pairs — a counterpart who wants the name after the
  fact asks through the request lane (ADR-0163) or receives the person's own
  explicit grant. For the same reason the engine ships with NO backfill:
  pairs that were already mutual at deploy time stay closed until their next
  reach or the person's own act. The original ruling's ship-time backfill of
  Express interest grants predates this revision and stands as history.

- **An employment is never agreed with an anonymous person: the floor under
  acceptance** (2026-09-03 revision, design ruling D-039). The
  candidate has no acceptance screen — `accepted` is the employer's verb
  (`transitionCandidacy`, MCP `transition_candidacy`) — so the person's
  door is placed where the seam cannot open the name for them. At every
  `offered` reach (forward jumps included), AFTER the milestone seam's
  identity arm has run, the candidacy choke reads the pair's consent fold;
  still below `full` (`private`, a stage not yet reached, a non-retroactive
  loosening, or the person's own standing withdrawal) it files the
  platform's own identity share request (origin code `offer`), open, once
  per pair × job, a declined earlier round notwithstanding (the `offered`
  reach is a new event, and without the name no acceptance can be recorded)
  — and the person answers it with the request lane's one grammar
  (ADR-0163), which is the same shape as the Express interest confirmation: an act
  on a screen that names the disclosure. The `accepted` transition, from any
  origin,
  refuses typed (`identity_closed`) while the fold is still below `full`
  after the seam ran, rolling the whole transition back — web and MCP
  surface the same reason, and the way through is the person's answer,
  never the employer's retry. `converted` re-reads nothing: `accepted`
  already passed the floor, and rows already `accepted` with the name
  closed are not revisited (no backfill, as above). Refusing `offered`
  itself was rejected: that reach IS the event that asks the person, and an
  employer unable to record it would leave the person no door.

- **Confirmation copy reads the record before the policy** (2026-09-03
  revision, design ruling D-040). The Express interest confirmation — on a
  job from search, or as the answer to a proposal — promises a disclosure
  the seam may not perform: the seam correctly writes nothing over the
  person's own explicit withdrawal, and says nothing new over a pair already
  at `full`. So the person's own screens fold the pair's consent stream
  FIRST and branch three ways — already `full` ("the name is already shared
  with this company"), the person's own withdrawal latest ("you stopped
  sharing your name with this company; this Express interest does not reopen it — a
  share request from the company does") — and only otherwise on the policy
  as before. Both entrances of Express interest follow the same three arms and
  neither says "the name opens on a mutual" over the first two. What the
  screen promises is what the seam will do.

## Alternatives considered

- **Fit the document to the implementation** (drop the promise from the
  policy) — rejected by the maintainer ruling; the promise is the product.
- **Mutual as a full-disclosure trigger** — originally rejected ("pair
  formation contains an employer act"); OVERTURNED by the 2026-08-30
  revision: the person's half of a mutual is their own Express interest on a screen
  that names the disclosure, so the exclusion contradicted the shipped
  promise.
  What survives of the original concern is the guard against the employer
  acting alone: a policy the person set is the consent's standing form, and
  `private` keeps every automatic door shut.
- **Read-time policy composition (the material gate's shape) for the name**
  — rejected: evaluating policy×reach at read time makes a loosened policy
  open already-reached pairs retroactively, against the non-retroactivity
  ruling. The identity engine records at the fire point only; aligning the
  material gate to the same posture is follow-up work.
- **A candidate-side acceptance verb as the floor** — deferred,
  not adopted here: it spans a decision kind, the candidacy choke, the
  notification kinds, and the pipeline copy, while the floor the ruling
  asks for (no acceptance without the name) is structural through the
  choke's typed refusal; making acceptance the person's act is a product
  question of its own.
- **Turning re-application into an explicit re-grant** —
  rejected: it would change the seam's posture at one fire point only,
  doubling the mutual-interest path and edging automation over the
  person's explicit withdrawal; the copy follows the record instead, and
  the request lane is the way back.
- **A per-surface default-level table** — rejected: an exception table rots
  against a single fold rule, and the surfaces that need full identity
  derive it from the Express interest grant anyway.
- **A new event kind (`application`)** — rejected:
  the confirmation screen makes Express interest the same shape as on-screen
  consent, so the existing `granted` event suffices and the append-only
  stream's vocabulary stays closed. (`grant_trigger = "application"` is a
  different axis — WHY a seam grant fired — and is DORMANT since the
  application door retired: no producer, the member and the CHECK
  stay so already-written rows keep reading.)
- **Recording a `disclosure_events` row per gated read** — rejected: a list
  render is a projection, not a discrete crossing; per-read append would be
  unbounded write amplification of the capture layer with no added
  demonstrability beyond the grant row itself.

## Consequences

- Employer surfaces must be able to render an anonymous candidate card that
  supports a real judgment (skills, work history, desired conditions) — the
  design guideline's mask-copy standard applies, and the pseudonymous handle
  gives the card a stable call-name without a lookup table.
- Withdrawal genuinely closes identity everywhere at once; support surfaces
  must not cache a name past the fold.
- Free-text snippets remain `full`-granularity (free text may carry the
  name, ADR-0067 rule 4): in the job→persons direction a hit whose snippet
  quotes the person's own text is dropped below `full`, never degraded.
  Employer candidate search does not exist, so the matching read is the only
  employer-facing surface this rule touches; the candidate's own job search
  quotes posting text and is outside it.
- Message bodies sit outside the fold's reach: they are the person's own
  free text — erasable content, not capture (ADR-0069) — and the projection
  never scans them. A person who writes their name into a message discloses
  it themselves; no read folds it back.
- The seam writes at most one grant per pair PER EPOCH (the armed
  condition), so the stream's volume is bounded by pairs times their
  closures, not by reaches; the person's explicit verbs keep appending
  without dedupe as before.
- The person's chosen stage is never shown to an employer — employer copy
  says only that disclosure follows the person's setting (no stage value in
  any employer register), so caution carries no selection penalty.
