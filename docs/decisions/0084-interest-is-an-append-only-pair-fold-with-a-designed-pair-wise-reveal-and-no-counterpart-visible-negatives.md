# 0084 — Interest is an append-only pair fold with a designed pair-wise reveal and no counterpart-visible negatives

Status: Accepted (2026-07-03, revised 2026-08-05, revised 2026-09-18, revised 2026-12-27 — the company's decline no longer dissolves a mutual pair)

## Context

The capture migration in ADR-0064 fixed the `interests` / `availability_signals` capture format with zero
writers. This decision adds the first ones. Mutual (mutual interest — the candidate's Express interest
met by the employer's proposal) is the matching layer's learning label, and
negatives (a withdrawal is not a decline) are its most valuable, most
privacy-sensitive signals; Save privately, the candidate's private bookmark, is a
weak verb the counterpart never sees. Once users express interest, the
semantics of what the other side sees — and when history can be rewritten —
are effectively irreversible product promises. The web UI and the
interest MCP tools must share one set of semantics, or agent callers
and humans would observe different truths.

## Decision

- **State is a pure fold, never a mutation.** Every verb appends an
  `interests` row; one person↔job pair's current state is
  `resolveInterestState` (`@matchwire/schema`): per side, the latest strong
  verb (`interested`/`offered`/`passed`/`not_interested`/`withdrawn`/
  `declined`) wins in the `(occurredAt, createdAt, id)` total order; weak
  verbs (`saved`/`dismissed`) never change strong state; `mutual` ⇔ the
  candidate arm's strong state is `interested` (Express interest) and the employer
  arm's strong state is `offered` (Proposal — the employer's move is a proposal
  of one or several of its jobs, never an "interested verb"; rows written as
  `job_to_person` × `interested` before the proposal vocabulary reached `main` are
  folded as `offered`, because history is never rewritten). Re-interest after a withdrawal, or a
  re-proposal after an employer decline, restores mutuality —
  history is never overwritten. **Mutual interest is a fixed fact** (product
  canon D-059, ADR-0235 §2; revised 2026-09-18 and 2026-12-27): on a pair
  whose prior fold is mutual, a strong verb other than the side's own yes
  (`withdrawn` / `not_interested` / `passed` from the person, `declined` /
  `not_interested` from the company) refuses `already_mutual` at
  the one writer and writes nothing — the rule is over the fold, not a
  spelling, so every door (the job page, the no-JS post, the engagement
  page, MCP `express_interest`, the match card's undo) meets the same gate;
  the weak verbs pass. Before the 2026-12-27 revision the company's strong
  negatives dissolved a mutual pair, over MCP alone and without a reason; the rows they
  wrote stay, and every reader still folds them. A company that stops after mutual interest ends the
  selection on the job (`endSelection`, ADR-0089): the person is told, and
  the interest rows keep the fact that both wanted to talk. A person who withdrew
  from a selection on a job stays in that mutual pair, and their next `interested`
  renews it: the fold does not move, and the writer adds a second
  `mutual_interest` outcome for the pair, once per withdrawal (ADR-0142).
  Kind↔direction is ONE table of the
  vocabulary itself (`INTEREST_KIND_DIRECTION`): `interested`, `passed` and
  `withdrawn` (the candidate's withdrawal) are candidate-initiated
  (`person_to_job` only), `offered` and `declined` (the employer's decline)
  employer-initiated (`job_to_person` only). The candidate passing on a
  proposal (Pass, `passed`) is not a negative in the counterpart's sense:
  it enters no decided record and notifies nobody, the employer's status
  line alone reads it as “You can propose again”, and a fresh proposal
  reopens the pair (`isProposalOpen`, the one definition of an OPEN
  proposal: the employer's `offered` stands, the pair is not mutual, and the
  candidate has said nothing since the offer).
- **Writes go through choke points in `@matchwire/db`** — `recordInterest`
  (the only `interests` writer) and `saveIntent` (profile merge + per-changed-
  axis `availability_signals` echo in ONE transaction). Stage1 expression is
  same-organization: actor, person, and job must resolve inside the caller's
  organization or the write refuses (typed `InterestRefusedError`, nothing written). Mutual
  detection happens IN the writing transaction: the transition into mutual
  appends exactly one `match_outcomes` row (`kind: "mutual_interest"`,
  `detail` = the two winning interest event ids). Two locks keep the fold
  and the notifications deterministic: writes on one pair are serialized by
  a transaction-scoped advisory lock (concurrent cross-side writes would
  otherwise fold a stale prior state and lose or duplicate the outcome), and
  the pair's stream appends IN ORDER — an `occurredAt` predating an existing
  pair event is refused, so the write-time fold and the publish-time
  "up to this event" fold always agree.
- **The reveal is designed and pair-wise.** Positive interest reveals ONLY
  itself: the employer's proposal (the `offered` transition short of mutual)
  notifies the determinate candidate (`proposal_received`, subject
  organization, ungated — one delivery per `proposeJobs` call, landing on
  the one decision item per company); the mutual transition
  notifies the candidate and the employer actor (`mutual_interest`, subject
  person, gated `anonymous` — so a future cross-organization recipient reuses the
  disclosure gate in ADR-0067 with zero new code). Candidate one-sided interest is revealed to
  the employer side through the pull panel (`listJobInterests`) (the job's
  `new_candidate` delivery to its staff, ADR-0068, retired with the
  application door). Org
  membership alone does not determine which staff member should receive a
  candidate-interest push; without an explicit owner/subscription selection
  rule, fan-out would be noisy and privacy-expanding. Notifications publish
  row-first AFTER commit with dedupe
  keys (`proposal:<organizationId>:<personToken>:<interestId>`,
  `mutual_interest:<outcomeId>`), re-issuable idempotently via
  `publishInterestNotifications` (as in ADR-0068 and ADR-0069).
- **Negatives and weak verbs are private to the actor + capture.** They never
  notify and never surface to the counterpart, who observes only the loss of
  mutuality — with ONE designed exception (product canon §3 4.): the
  employer's current status of a proposed job reads a candidate-side verb
  after the offer as “Passed on {date} — you can propose again”, a line that carries no
  reason and no distinction between `passed`, `withdrawn` and
  `not_interested`. Rationale (the capture layer's only free text) is
  accepted only on `withdrawn`/`declined` — never on `passed` — and is never
  shown to the counterpart.
- **`openToWork` is a value DERIVED from job search intent, never an independent
  preference.** This makes a non-disclosing intent carrying disclosure enabled a
  structurally unrepresentable contradiction.
  Disclosure follows from what the person
  said about their intent: `openToWork := mobility ∈ {open_to_move,
actively_looking}` (“Open to the right opportunity” or more — the user journey; `not_looking`
  is outside matching entirely), via the ONE pure function
  `deriveOpenToWork` in `@matchwire/schema`.
  The profile write chokes (`saveCandidateProfile` / `createCandidateProfile`)
  normalize the stored key to the derived value on EVERY write
  (`applyDerivedOpenToWork` — consistent documents pass through untouched,
  preserving export fidelity), so the
  half-state is structurally unrepresentable on every path (web, `saveIntent`,
  merge, import) — a contradicting merged/imported value is silently
  normalized (the `normalizeMobility` posture), and only `saveIntent`'s own
  compatibility-only explicit `openToWork` input earns a typed educational refusal
  (accepted while it matches the derivation, for backward compatibility).
  `openToWork` is a stored boolean in the erasable profile, emits NO capture echo,
  keeps deny-by-default (unset intent derives false), and keeps feeding the
  partial-index/facet pushdown. Historical `profile_versions` snapshots remain
  untouched. It gates the intent fields
  (job search intent · side job intent · availability) on every non-self surface — while a
  person's explicit pair verbs remain visible on the affected job's panel.
  Revised 2026-08-10 (ADR-0165): the gate's OPENING predicate is
  two-axis — derived `openToWork` or the side-job sibling
  `deriveOpenToSideJob` (`sideJobDesire = open`) opens it, so a side-job-only
  person disclosing nothing on the job-change axis still discloses. The
  `openToWork` derivation, the stored-column invariant, and the rest of this
  bullet are unchanged; the side-job arm additionally carries ADR-0165's
  fail-closed own-employer blind.
  The gating projection is the ONE pure function `disclosedIntent` in
  `@matchwire/schema`. Every surface uses it, including card surfaces via
  the shared `candidateCardFields` helper (the application code review
  covered the remaining web callers); a private re-implementation is a
  disclosure-drift hazard and is forbidden. Extended by ADR-0117: the projection takes a REQUIRED
  viewer scope — same-tenant surfaces pass `intra_tenant` and keep this
  ADR's behavior bit-for-bit; a cross-tenant viewer is additionally blinded
  when it is one of the candidate's employer orgs or on their org deny
  list, and a profile document served to any non-self viewer is stripped of
  the intent fields (`stripIntentFields`) so intent rides only as the
  gate's separate output. UI surfaces carry no openToWork control: the
  disclosure sentence
  appears state-dependently, exactly when the selected intent is one that
  starts disclosure — never as a standing footnote.
- **job search intent has ONE canonical vocabulary and ONE editing surface.**
  The vocabulary is the ordered three-level `MOBILITY_LEVELS` (`not_looking <
open_to_move < actively_looking` — Not looking now / Open to the right opportunity / Actively looking),
  and the only label set is `intent:mobility.*` (`/profile` keeps a path,
  not a
  control). The single editing surface is `/conditions` (Preferences — the v6
  design's home for intent: intent IS a working condition, and Delegation lives
  beside it), with `/intent` redirecting there. The side-job kinds
  (`open_to_side_job` / `not_open_to_side_job`) are side job intent, not job search intent:
  do not belong on `CandidateProfile.mobility`; the write choke
  (`saveCandidateProfile`) normalizes them onto `sideJobDesire` via the pure
  `normalizeMobility` (idempotent; an explicit `sideJobDesire` is never
  overwritten), and displays render a stored out-of-band value as Not set,
  never the raw enum. Candidate profile 3.0.0 narrowed the field
  type to the three levels: the side-job kinds are signal kinds only, one
  `persons`-only migration moved every stored side-job value onto
  `sideJobDesire` (deriving `openToWork` off), and the choke keeps folding a
  residual value a door may still send.
  Revised 2026-08-05: the level `open_to_info` (Gathering information)
  is retired — its promised market-observation behavior was unreachable
  (`deriveOpenToWork` false pauses the report itself), making it
  behavior-identical to `not_looking`; stored rows migrated onto
  `not_looking` (drizzle 0110), the write choke self-heals a residual
  legacy value the same way (`normalizeMobility`), and the contract took a
  minor bump to 1.12.0 — a deliberate pre-launch exception to the
  additive-only rule (ADR-0065/0073), adjudicated under the standing
  pre-launch posture (AGENTS.md); the rule itself stands.
  Revised 2026-09-06: the level `ready_to_move` (Immediately) is
  retired — the product canon names three intentions and does not separate
  "can move at once" from "actively looking"; stored rows migrated onto
  `actively_looking` (drizzle 0205, both disclose so nothing but the label
  changes), the write choke self-heals a residual value the same way, the
  append-only signal history keeps its rows and the outward fold still reads
  them as disclosing, and the contract took a minor bump to 2.6.0 under the
  same pre-launch exception as 1.12.0.

## Alternatives considered

- **Mutable pair-state row (upsert current state)** — loses the event
  history the fold and future learning need verbatim; capture tables are
  append-only by format (ADR-0064).
- **Mutual detection as a scheduled job** — the transition is computable in
  the writing transaction; a job adds latency and a second writer to reason
  about.
- **Notify every organization member on every candidate Express interest** (an
  org-wide fan-out) — membership does not identify the responsible
  recipient, while notifying every member expands exposure. The pull panel is
  deterministic (the job's former `new_candidate` delivery, ADR-0068, is
  dormant since the removal of the application door — the record opens on the employer's own proposal).
- **One notification kind for both directions** — `NOTIFICATION_KIND_MAP`
  binds one subject kind per kind, and the employer-recipient direction needs
  person-gating that a job-subject kind cannot express.
- **Revealing counterpart negatives ("declined you")** — poisons honest
  signaling; the marketplace learns from negatives precisely because
  expressing them is safe.

## Consequences

- The MCP tools reuse `recordInterest`/`saveIntent`/the read models
  unchanged; agent callers and humans observe identical reveal semantics.
- The interest stream is replayable: any surface can re-derive pair state at
  any point of the total order (this is how `publishInterestNotifications`
  re-issues deterministically).
- A repeat verb with no strong-state transition publishes nothing — the
  transition guard plus dedupe keys make notification storms structurally
  impossible.
- Cross-organization interest writes are denied under the legal posture in ADR-0093;
  reads and notifications already run through `canDisclose`, so lifting that
  constraint is additive.
- Candidate one-sided interest remains pull-only until a product-owned
  recipient-selection rule exists; adding that rule is an additive
  subscription/fan-out change, not a schema change.
