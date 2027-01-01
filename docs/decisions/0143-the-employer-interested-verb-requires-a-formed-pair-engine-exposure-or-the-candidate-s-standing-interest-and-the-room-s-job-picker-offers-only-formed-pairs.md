# 0143 — The employer's proposal requires a candidate the organization may see — engine exposure or the candidate's own Express interest — and offers any of its published jobs

Status: Accepted (2026-08-01, revised 2026-12-14 — the organization's standing proposal on a job the staff member can see is the third arm; revised 2026-12-23 — a proposal to a candidate who refused the organization is refused as `cannot_propose`, the terms row included; revised 2026-12-31 — a person outside matching takes a new proposal only where they came to the organization themselves; revised 2027-01-01 — `cannot_propose` names the terms only when they were proposed alone and no record of terms stands)

## Context

ADR-0135 retired employer-initiated sending and kept exactly one employer
move inside a match: the proposal (`job_to_person` × `offered` through the
one choke `proposeJobs`, which composes the one interests writer), defined
by the adjudication as mutual intent inside a match — match progression,
not sending. ADR-0141 retired
talent-pool auto rules under the bar "automation may organize, never
source", and recorded one follow-up as explicitly undecided: the candidate
detail page's proposal picker offers the organization's published jobs
without match context. This is that ruling.

The tension, concretely: the proposal's choke carried no premise on the
candidate — staff could open any candidate's detail page, pick ANY
published job from the picker (or hand-type a `?job=` URL), and write the
organization's first proposal to that person. A strong transition publishes
the proposal notification (`proposal_received`) to the candidate, naming the
organization and the jobs. On a candidate the organization has never been
shown, that is a wordless first touch — employer-initiated contact wearing
the proposal's name:

- It makes ADR-0135's definition false on the only employer move a
  candidate ever receives (a proposal "inside a match" where no match
  exists).
- It breaks the premise of ADR-0137's invisibility design — "the employer
  cannot send, so there is nothing to drop" — a refused organization could
  still land a proposal notification through a freely composed pair.
- It bypasses ADR-0136's one-active-pair discipline, which binds engine-side
  serving only.
- ADR-0133 already governs this move's VOLUME (new-matching pause with the
  inbound-response exemption); only the premise on the candidate was
  missing.

What already exists structurally: engine serving on the person direction
stamps the served pair into the exposure log (an impressions row carrying
the job in its serving context — exposure-or-fail, ADR-0072), and a
candidate's own Express interest toward a job is readable from the pair fold (the
same read the ADR-0133 inbound exemption uses). Both shipped golden journeys
reach the proposal through those two doors; no shipped flow depends on free
composition.

## Decision

- **The proposal requires a candidate its staff member may see.**
  `job_to_person` × `offered` writes only toward a person on whom at least
  one arm holds, evaluated on the candidate axis — the person against the
  organization's jobs the proposing staff member can see (ADR-0149), not
  against the proposed job:
  - **arm-exposure** — the engine showed this person to the organization: an
    exposure row exists in the organization with the person as the shown
    item and ANY of those jobs stamped as its serving context
    (`context.jobId`). The stamp, not the surface name, is the key: any
    person-direction serving surface that stamps its job admits the
    candidate automatically, present or future; browse/pool reads that stamp
    nothing never do.
  - **arm-inbound** — the candidate came to the organization themselves: the
    pair fold's candidate side holds a standing Express interest toward one of those
    jobs — the SAME predicate the ADR-0133 inbound exemption
    reads, lifted from the job to the organization, so answering a
    candidate's own Express interest and the inbound exemption cut at the same line.
    The candidate's Express interest from search is exactly this arm (ADR-0089
    capture), and the job page tells such a candidate apart from an engine
    match.
  - **arm-proposal** — the organization's own proposal stands on one of
    those jobs: the pair fold's employer side holds `offered`, whether it
    awaits an answer, became mutual, or was passed and is proposable again —
    exactly the rows the job page's list shows beside the person. A proposal
    row is written only through this same premise, so this arm admits no
    candidate the organization had not already met through one of the two
    arms above; it lets every staff member who sees the job act on what that
    job's page already shows them. Without it, a person met only on a job
    kept to its assignees and then proposed a job everyone sees was listed
    on that job's page as “Awaiting reply”, and after a pass as “You can propose again”,
    while the person's own page showed another staff member no proposal and
    the write refused them. Like a pass, a later withdrawal of
    the Express interest that first admitted the person does not close the premise
    while the proposal stands. What stops further proposals is the
    candidate's refusal of the organization (product canon §3 4.) or the
    candidate's own intentions, below. The arm
    admits a person to the
    proposal; it is not a formed pair, so the job choice that lists the
    person's formed pairs (the `?job=` selector of the candidate's page)
    does not list the job for it.

  The proposal is a staff member's move, so its premise is read on the
  staff face. A pair formed, or a proposal standing, only on a job kept to
  its assignees is a pair
  for that job's people — its assignees, and after escheat an admin — and
  for every other staff member the person stands where a person the
  organization never met stands: the same empty picker, the same refusal. A
  caller bound to no person holds the jobs the whole staff sees. What the
  candidate disclosed to the organization — a real name after mutual
  interest — is not part of this premise and is not narrowed (ADR-0149).

- **The proposed job is any of the organization's published jobs.** Once
  the candidate is inside the premise, the proposal may name one
  or several of its published jobs — not only the job the engine matched —
  except a job the candidate's private conditions exclude: that job
  shows “Cannot propose” with no reason, and the choke refuses it with
  nothing written (rule-based exclusion over registered conditions is
  matching, not a judgment, and the private condition itself is never
  disclosed). The proposal may instead name no job at all — terms independent
  of any job posting; the candidate's Express interest then forms a mutual that holds
  no job, and the pair's one chat opens on the agreed-terms topic (product
  canon §3).
- **Enforcement lives in the choke; the refusal is typed and oracle-free.**
  The premise is ONE predicate in `@matchwire/db` (the organization's
  formed-pair job set with its standing proposals, as the acting staff
  viewer holds it, `proposalPremiseJobIds` — non-empty ⇔ the premise holds;
  the viewer is a
  required argument, so no reader states the premise without saying whose
  it is), on the candidate axis, enforced inside
  `recordInterestCore`'s transaction for every `offered` row — every writer,
  present and future (the web action and MCP `propose_jobs` both compose
  `proposeJobs`), meets it; no caller can compose around it. A candidate outside the premise refuses with the typed reason
  `pair_not_formed`, writing nothing, and the refusal message is ONE
  sentence for every refused case — never shown, dormant rule-era supply,
  formed or proposed only on a job the staff member cannot see — no refusal
  oracle. A candidate the organization was shown and who then refused it
  stays inside the premise and is answered per row, below.
  The per-row refusal is `cannot_propose`, naming only the rows — the
  excluded job ids, or the terms row when the terms were proposed alone —
  and it too carries no reason: `proposeJobs` decides a job with the
  engine's own eligibility predicate (`matchEligibilitySql`), so a job the
  engine would never show is a job the employer cannot propose, and a whole
  batch lands or nothing does. A job that is on hold, filled or closed is
  refused before that and with its own word, `not_accepting`, because its
  state is the company's own knowledge (ADR-0234), and the picker shows
  “Cannot propose” on it too.
- **The picker lists the organization's published jobs.** The candidate
  detail page derives its picker from the same premise on the candidate
  axis: for a candidate inside the premise, every published job the staff
  member can see, with
  “Cannot propose” on the jobs the candidate's private conditions exclude;
  for a candidate outside the premise it explains the premise instead of
  offering a picker. The `?job=` comparison view stays read-only and
  unrestricted — doors keep passing any published job's context, and
  judgment material (the Comparison table, evaluation, triage, pools, the
  watchlist) stays free; only the write that reaches the candidate is
  premised. On a `?job=` view of a candidate outside the premise the
  proposal card keeps showing pair state but offers no proposal.
- **Current eligibility enters per job, through the ONE seam.** The premise
  checks how the candidate came into the organization's view; which of the
  published jobs may then be proposed is the engine's own eligibility
  predicate (`matchEligibilitySql`, the ONE seam — reasoned declines,
  one-active-pair, profile readiness, the person's intentions, and every rule
  that seam grows), read
  per job by `proposeJobs` and the picker and never re-implemented. The
  candidate's refusal of the organization is one rule of that seam: it
  excludes every job of the organization, so a proposal to such a candidate
  is refused through the same rule and with the same word as any job the
  matching rules exclude (`cannot_propose`). The terms row compares no
  condition, so `proposeJobs` reads the refusal for it and refuses it with
  the same word, because rejection of the company
  prevents further proposals and a pass does not (product canon §3 4.). The answer never names
  the refusal: to the organization it reads as any other excluded row
  (ADR-0137).
- **`cannot_propose` names the terms only when they were proposed alone.**
  Once the premise holds and every proposed job is recruiting, `proposeJobs`
  answers in this order, and the first answer that applies is the whole
  answer:
  1. `cannot_propose` with the excluded job ids. It says nothing of the
     terms, whether or not the proposal includes them, so it is the same for
     every cause.
  2. `already_proposed` with the jobs and the terms that wait or are mutual.
     A standing record of terms gets this answer whether or not the terms
     could be proposed again.
  3. `cannot_propose` with the terms, for the two causes that exclude them:
     the candidate's refusal of the organization, and a person outside
     matching (next item). Both exclude every job too, so this answer is
     reached only by terms proposed alone.
  4. The limits of the organization and of the job (ADR-0133). They come
     last, so the organization is never told to lift a limit for a proposal
     that would be refused anyway.

  The picker's terms row carries no mark when step 3 would refuse the terms.
  The refusal has no field on the wire (ADR-0137), so only the write answers.

- **A person outside matching takes a new proposal only where they came to the
  organization themselves.** A person who wants neither a new job nor side
  work, or who has not chosen, is outside matching (ADR-0165), so every job
  and the terms row refuse with `cannot_propose`, in the same words as above.
  The rule does not apply while the person started the relationship and it
  still stands: their Express interest stands on any of its jobs and has not
  become mutual, or the pair's chat is open. The organization is then answering
  the person, or talking with them. Its own decline of one job does not end the
  person's Express interest, so it may turn that job down and propose another.
  The person ends it by withdrawing the Express interest or refusing the
  organization. A withdrawn Express interest, a proposal
  that waits or was passed, a match card and a closed chat do not lift the
  rule, because an exposure never expires and the organization could otherwise
  go on proposing for good. A proposal sent before the person changed their
  intentions stays, and the person can still answer it. Only the proposal path
  states this exception to the seam. The engine never does, so the same person
  stays out of the match results.
- **Scope: the proposal.** Candidate-side moves (contact starts with the
  candidate), negative/weak verbs (structurally private, no contact
  consequence), and the Express interest's capture composition stay premise-free.
  The premise does not require the job that admitted the candidate to still
  be published — every arm implies publication at admission time (a
  proposal names only published jobs), and
  post-unpublish residue is inert — while the proposed job is drawn from the
  jobs published now.

## Alternatives considered

- **Canonize free composition as the shelf's legitimate exit (docs-only)** —
  rejected. It would keep ADR-0135's definition permanently false on the
  candidate-facing move; it would force choosing between accepting proposal
  notifications to refused candidates and re-introducing the rejected send
  gate (a refusal-consulting write check) — both against recorded rulings;
  and it would make the human shelf asymmetric with ADR-0141's automation
  bar (organize, never source). The shelf's exit exists without it: the
  market is one shared pool, so shelved people keep entering engine matching
  for new jobs — bringing them into the organization's view — and
  candidate-initiated paths and evaluation/triage remain.
- **Keep free composition, drop only the notification** — rejected; the
  proposal notification is the proposal's designed reveal (ADR-0084). An
  unnotified standing proposal would ambush mutuality without the candidate
  ever knowing, breaking the consent face of reciprocity.
- **Retire the picker only, leave the proposal free** — rejected;
  hand-typed `?job=` and anchor contexts keep the write reachable. The
  premise belongs at the single write choke; the picker narrowing is its
  projection.
- **Restrict the proposal to the matched job only (a premise on the pair)**
  — rejected; the organization's judgment material is the candidate, and
  the job that matched is only how the candidate came into view. Binding the
  proposal to that one job would send the employer back to the engine to
  offer a better-fitting job it has already published. The
  private-condition exclusion is the only per-job cut, and it is matching,
  not a premise.
- **Count the organization's proposal only while it awaits an answer** —
  rejected; a pass would drop the arm, and the job page's
  “You can propose again” would again stand beside a write that refuses.
- **Count a proposal on a job the staff member cannot see** — rejected
  ; a job kept to its assignees is not named to anyone else, by an
  indirect sign either. That a person proposed a visible job was met on a
  job the reader cannot see stays readable, a residue ADR-0149 accepts.
- **Add a candidacy-existence arm** — rejected; a candidacy opens only at
  mutual, which already implies the candidate's own Express interest (arm-inbound),
  and a withdrawn candidacy must not keep the candidate approachable (ended
  relations never re-surface).
- **Serve-time recomputation ("would the engine propose this person to this
  organization now")** — rejected; top-K is a ranking, not a predicate, and
  unusable as a premise. The exposure log is the primary fact "the engine
  showed this person" (exposure-or-fail's one-way door), and it preserves
  the shelf's time-shifted value (star today, act later).
- **Refuse every proposal to a person outside matching** — rejected; the
  organization could not answer an application, and a person who asks in the
  chat for another job would get nothing.
- **Lift the intentions rule for any past contact** — rejected; that would
  include a relationship that has ended.
- **Leave the terms row outside the intentions rule** — rejected; it would
  leave one way to send a new proposal to a person whom the product calls
  outside matching.
- **Compose current eligibility (refusal / one-active-pair) into the
  premise** — rejected here; eligibility is engine-serving discipline with
  ONE seam, and a second enforcement point would fork it. If composition
  ever becomes necessary, reusing that seam itself is the bar.

## Consequences

- The proposal is match progression by construction, not just by definition
  — ADR-0135's sentence becomes structurally true, and ADR-0137's design
  premise ("nothing to drop") holds again for candidates the organization
  was never shown.
- A candidate who was engine-exposed to an organization and THEN refused it
  receives no further proposal from it (every job shows “Cannot propose”, and
  the write refuses the terms row with the same word), and a job the
  seam excludes today (a reasoned decline, a selection record elsewhere)
  shows “Cannot propose”— how the candidate came into view stays permanent,
  current eligibility is consulted per job. A pass (Pass) is not a
  refusal: it leaves the job proposable again.
- Dormant rule-era pool members and hand-typed URLs lose proposal access
  until the candidate comes into the organization's view (engine exposure
  or the candidate's own Express interest) — the ADR-0141 shelf becomes
  organize-only in write terms, matching its automation bar.
- The picker's supply becomes observable state — which candidates may be
  proposed to, and which published jobs show “Cannot propose”— so its
  emptiness is meaningful and carries its own explanation in place.
- The proposal notification (`proposal_received`, one per `proposeJobs`
  call) regains a guarantee for candidates: it can only come from an
  organization the engine showed them to or one they approached themselves,
  and it arrives as one decision item per company (the `proposal` seat of
  the decision queue, keyed by organization), answered job by job with
  Express interest or Pass through `answerProposal`.
- Exposure rows become premise input, so the person-direction serving stamp
  (`context.jobId`) is load-bearing beyond analytics: a serving surface that
  omits the stamp admits no candidate (fails closed).
