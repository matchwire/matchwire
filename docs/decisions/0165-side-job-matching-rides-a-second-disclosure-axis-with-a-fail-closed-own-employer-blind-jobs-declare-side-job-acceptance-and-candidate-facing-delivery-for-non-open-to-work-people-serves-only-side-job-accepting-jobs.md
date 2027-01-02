# 0165 — Side-job matching rides a second disclosure axis with a fail-closed own-employer blind, jobs declare side-job acceptance, and candidate-facing delivery for non-open-to-work people serves only side-job-accepting jobs

Status: Accepted (2026-08-10)

## Context

Intent has two orthogonal axes (ADR-0084): job-change intent (`mobility`, the
ordered three levels `not_looking` / `open_to_move` / `actively_looking`) and
side-job desire (`sideJobDesire`, `not_open`/`open`). The disclosure derivation
`openToWork` reads the job-change axis alone, and the ONE intent gate
(`disclosedIntent`, ADR-0117) opens only while `openToWork` is true. The
combination Not looking for a new job × Open to side jobs — the side-job feature's primary persona
(employed people who will not change jobs but will take side work) —
is therefore expressible on the profile — the side-job desire reads
“Open to side jobs” on every mobility, and the job-change axis stays on its own row
— but structurally outside every employer surface, and nothing on the job side
can even say a posting accepts side workers.

Matching is where the gap bites. A person whose job-change axis is Not looking now
is outside matching entirely — no employer meets them, no proposal can reach
them, and the employer has no other channel to a candidate (it never searches
and never contacts first). A side-job-only person is therefore not merely
undisclosed: nothing can match them, although their profile says they would
take side work. Three things are closed at once — matching itself for that
person, disclosure (the employer cannot see the side-job desire, and the
decision seat's comparison card skips as intent-undisclosed), and the
candidate-facing lens (a side-job-only person is shown postings that cannot be
worked as a side job).

One constraint is decisive for the gate's shape. ADR-0117 §5 deliberately
keeps the intra-organization posture `openToWork`-only because a member's
derived openToWork IS the internal-mobility signal — disclosure to the
employer is the feature. The side-job axis has the opposite geometry: telling
a person's own employer that they want side work has no product upside and a
real downside (workplace side-job prohibitions), so the axis cannot simply be
OR-ed into the existing gate.

## Decision

- **Disclosure becomes two-axis; each axis keeps its own derivation.**
  `deriveOpenToSideJob(sideJobDesire)` is the side-job sibling of
  `deriveOpenToWork(mobility)` — pure, total over raw stored strings, true iff
  the stored desire is `open`. `openToWork` itself is untouched: it stays
  derived from mobility alone (ADR-0084), keeping the stored-column invariant,
  the write chokes, and the partial-index proof intact. The intent gate
  (`disclosedIntent`) opens when EITHER axis is outward; its output allowlist
  (mobility / sideJobDesire / availability) and the ADR-0117 viewer geometry
  are unchanged. Everything downstream of the gate — the candidate detail
  page's intent-and-preferences section, the decision seat's comparison
  card, pool and interest cards — inherits the second axis without
  surface-local rules.
- **The side-job arm is blind to the person's own employers, fail-closed.**
  The gate's scope carries the viewing organization and the person's employer
  organizations (structural `org_memberships` facts, never free-text work
  entries), and the side-job arm opens only when the gate can PROVE the viewer
  is not one of the person's employer organizations. A caller that cannot
  supply the employment facts gets the job-change-axis behavior only — the
  side-job arm stays closed by construction (deny-by-default, ADR-0067). The
  job-change arm deliberately keeps ADR-0117 §5's intra-organization posture:
  the blind narrows only the NEW disclosure, never the shipped one.
- **Jobs declare side-job acceptance as a first-class posting axis.**
  `sideJobAcceptance` `{available, detail?}` follows the visa-sponsorship /
  relocation-support pattern: absent = undisclosed, `false` is a disclosed no,
  prose detail optional. It is additive within the posting contract's major,
  orthogonal to `employmentType` (the same ruling as the candidate work
  entry's `sideJob` flag: engagement form and side-job-ness are different
  axes), and entered the ADR-0121 field-settings vocabulary like any other
  posting field while that mechanism existed (retired by ADR-0183). It is a
  declaration, not a requirement gate: it never blocks publishing and never
  enters the frame's axes.
- **Candidate-facing delivery narrows for side-job-only participants only.**
  Matching is mechanical over the two registered axes — the person's side job intent
  and the job's `sideJobAcceptance` — and the person→jobs serve (the
  candidate's own match reads and new-match notifications) adds one arm: when
  the person's job-change axis is not outward AND their side-job desire is
  open — the side-job-only participant, exactly the population this decision
  admits to matching — only postings with `sideJobAcceptance.available` are
  served, so their lens contains exactly the jobs they could actually take. A
  person with an outward job-change axis keeps the full market as today; a
  person with neither axis outward stays outside matching in both directions
  (Not looking now); a person with outward job-change intent and unset or not-open
  side-job desire is untouched (an undeclared-intent person losing their lens
  would be a regression this arm must never cause — the narrowing keys on the
  person's own positive declaration, never on the absence of one). The drop is silent, mirroring
  the refusal gate's posture (ADR-0137): no exclusion-reason arm is added,
  because a labeled count on the employer side would leak category-level
  intent of people whose intent that surface never disclosed.
- **The employer-facing direction leaves out only a person outside matching.**
  A person who wants neither a new job nor side work, or who has not chosen,
  never appears in an organization's match results. The rule is one more rule
  of the eligibility seam (`matchEligibilitySql`, ADR-0136), so a new proposal
  to that person is refused through the same rule, except where the person came
  to the organization themselves (ADR-0143). What already stands — a
  proposal, a chat, a selection — stays the person's to answer. An unanswered
  match card stands on neither side while the person is outside matching, and
  stands again if they come back before its days run out (ADR-0235 §1). A
  side-job-only person
  stays on the employer's match results with their intent gated exactly as
  before, and the employer's one move toward them is the proposal (ADR-0135)
  — of the matched job or another of its published jobs. No channel exists
  beside matching: the employer never searches and never contacts first.
- **Notifications and the person-only surfaces run under the same lens.**
  The two-axis outward state and the lens it implies are derived once — the
  same vocabulary as the matching arm — and read by the new-match
  notifications, the weekly report and the nightly assessment that records
  what a posting asks for and the person's profile does not say, so a
  side-job-only person's report is live rather than paused and speaks only
  of side-job-accepting jobs. Judgment-bearing moves —
  Express interest, the answer to a proposal, continuing after an interview — belong
  to the person or their own MCP-connected AI, which reads the same lensed
  market over MCP; the AI coordinator makes none of them. Scheduling and
  continuing carry forward a pair the person themselves chose to pursue, so
  they are lens-free.

## Alternatives considered

- **Widen `deriveOpenToWork` to read both axes** — one derivation, no gate
  change. Rejected: `openToWork` is the stored, index-proven signal of the
  JOB-CHANGE axis, and widening it would put a side-job meaning into a column
  whose backfill, write chokes, and partial index all assert the
  mobility-only derivation. It would also wake every downstream consumer
  with the FULL market rather than the side-job lens — matching,
  notifications, and the person-only surfaces reach side-job-only people
  through a lens precisely because an unlensed market would offer postings
  they cannot take.
- **A third `sideJobDesire` value (`open_only`)** — rejected because
  "only" is a statement about the job-change axis, re-entangling the
  two vocabularies ADR-0084 separated; the combination expresses it losslessly.
- **A new viewer-scope member for side-job contexts** — rejected by ADR-0117
  §6's composition law: audience values narrow disclosure, never widen it; a
  scope member that OPENS a closed gate would invert the law. The second axis
  belongs on the gate's opening predicate, with the scope still only
  narrowing.
- **Per-job disclosure (side-job desire visible only inside side-job-accepting
  job contexts)** — finer-grained, but it adds a job axis to a gate whose
  geometry is person×viewer, forcing every caller to thread a job context that
  several surfaces (pools, interest lists) do not have. The org-wide
  disclosure matches the shipped openToWork geometry, and the own-employer
  blind removes the one genuinely hazardous audience.
- **Symmetric narrowing of the employer-facing direction** (drop side-job-only
  people from the match results of non-side-job jobs) — rejected: the
  employer reads its own match results and proposes; a proposal the person's
  registered intent rules out is simply passed on (Pass), which leaves no
  history, and the person's own lens already contains only the jobs they could
  take. Narrowing the employer side would change a shipped behavior this
  decision has no mandate to change.
- **Reusing `employmentType` (PART_TIME / CONTRACTOR) as the side-job
  predicate** — a proxy, not a declaration: contractor work as a main job and
  a full-time-adjacent side engagement both break it, exactly the confusion
  the candidate work entry's orthogonal `sideJob` flag was introduced to
  avoid.

## Consequences

- The side-job-only persona becomes a real market participant: matched (over
  side-job-accepting jobs), disclosed (outside their own employers), and
  labeled “Open to side jobs” like every other open side-job desire; employers see
  the side-job desire on every intent surface and can read a posting's
  side-job acceptance.
- Every gate caller must supply employment facts to open the side-job arm; a
  surface that skips them fails closed rather than open. This is one more
  structural read per surface, and the cost of forgetting is under-disclosure,
  never over-disclosure.
- The privacy summary and the conditions surface must speak in two axes: the
  side-job desire now starts disclosure on its own, so its selection carries
  the state-dependent disclosure sentence exactly as the job-change levels do
  (ADR-0084's principle), and a single global disclosed/hidden binary becomes
  wrong copy.
- Matching, notifications and the weekly report read both
  axes, so a side-job-only person is matched, notified, and reported under
  the side-job lens. The dormant vocabulary is unchanged (both
  axes closed still reads as intent-off — Not looking now, outside matching), and
  `openToWork` itself remains the job-change axis's stored, index-proven
  signal — the lens, not that column, carries the narrowing.
- A caller-visible asymmetry remains by design: a side-job-only person
  appears on the employer's match results on any job, but their own lens
  contains only side-job-accepting jobs. For a person with no declared intent
  the delivery arm changes nothing in what the person's own reads serve — it
  activates on the declared side-job-only combination alone — while the
  organization's side leaves the person out until they choose.
