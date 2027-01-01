# 0137 — Candidate refusal and reasoned employer declines are matching-eligibility rules — the refusal is invisible to employers, decline reasons to candidates, and neither is consent

Status: Accepted (2026-07-31)

## Context

The 2026-07-28 UX audit adjudication redesigned "may we be in contact" as a matching rule, not a
send gate: the platform has no employer-initiated outreach to gate (ADR-0135),
employers meet candidates only as match results (ADR-0134), and the engine
already enforces one active pair per organization × candidate at a single
eligibility seam (ADR-0136). Two halves were left open, both named by ADR-0136
as this decision's territory: the candidate-side refusal ("Exclude this company")
and what happens after an employer declines — until now a declined candidacy
released the pair immediately, so a declined candidate could re-surface on the
very next serve with no memory of why they were declined.

The adjudication also fixed the human terms: a candidate's refusal must leave
nothing visible or inferable on the employer side; an employer's decline —
including its reason and any cooling period — must leave nothing visible or
inferable on the candidate side; a decline is always one of three reasons with
distinct release physics; and a re-entry must always say what the prior
reason was and what changed.

Consent is a neighboring but different axis: ADR-0067's consent stream sets
the disclosure LEVEL of a person's data toward an organization. The refusal
must not be expressed through it.

## Decision

- **The candidate refusal is a person-owned, organization-keyed standing
  preference that gates matching in BOTH directions.** While active, the
  engine proposes neither that organization's jobs to the person nor the
  person to that organization's jobs. Since the consolidation in ADR-0205 the
  refusal IS the unified “Companies excluded from matching” entity — the UI display
  name; _refusal_ stays the implementation and wire name — and it also
  supplies the intent viewer scope's deny set (ADR-0117's residual
  protection). It is a mutable, erasable preference
  (the ADR-0117 deny-list shape: active row until revoked, one-shot
  revocation, a later refusal is a new row, history stays readable — plus,
  since that consolidation, a designation-time snapshot of the org's official name for
  display). Adding,
  removing and reading a refusal are the person's own acts, and the person's
  own connected AI holds the add and the read: the
  candidate-realm, subject-bound, ungated `add_refusal` writes through the
  same choke as the person's own screen, and the candidate-realm,
  subject-bound `list_refusals` lists the person's own active
  refusals over the same seam their settings page reads. Removal is the
  person's own screen move only — the privacy page's two-step confirmation
  into `revokeCandidateRefusal` — and no MCP tool and no scope string
  spell it (ADR-0205). Authority for the add is the
  OAuth tier the person granted, never a per-verb gate — a designation is a
  narrowing of the person's own match exposure whose worst failure is a lost
  opportunity the person can undo on their screen at any time.
  An active exclusion bound to a company prevents the candidate and their
  representative AI from expressing interest in a job at that company
  (`recordInterest`) or answering “Interested” to its proposal of terms
  (`answerProposal`). Both actions can open a chat and disclose the
  candidate's name. The exclusion applies even when the company proposed
  the terms first. If the company has paused new relationships, the
  candidate still sees the pause first when answering proposed terms.
  Otherwise both actions return `refused_organization` without writing
  anything. Web and MCP tell the candidate how to remove the exclusion.
  The proposal stays open so the company cannot infer the exclusion from
  a withdrawal. The candidate can still pass, or remove the exclusion and
  answer the same proposal. An unbound name and the automatic exclusion of
  a current employer leave both forms of interest available (ADR-0205).
- **The refusal is invisible to employers in every representation — absence
  is the contract.** No wire field, no notification, no employer-facing MCP
  tool, no
  exclusion-count arm: refused people simply do not appear, indistinguishable
  from people the content never matched. The eligibility seam's exclusion
  breakdown (the counted reasons in the job page's match-results footer)
  deliberately carries NO refusal arm, and a guard pins that the
  counted-reason vocabulary never grows one.
- **The employer decline is an organization-internal suppression record
  with a closed four-kind vocabulary** — three reasoned kinds the decline
  form offers, and the matched candidate's reason-less pass — each kind with
  its own release physics:
  - `company_unfit` (Poor company fit) — suppresses the pair for EVERY job
    of the organization, indefinitely; only an explicit release ends it; the
    free-text rationale is mandatory at registration.
  - `requirements_unmet` (Does not meet this job's requirements) — suppresses that job
    only; it LAPSES when either side's matching-relevant content changes
    (the person's career / skills / stated preferences, or the job's
    requirements / offered terms). The change is observed at the two write
    choke points as a scoped-projection comparison — deterministic, at write
    time, never a timer and never a serve-time content diff.
  - `timing_not_now` (Wrong timing) — suppresses that job only,
    until a named date chosen at registration; the date is evaluated at
    serve time (waiting is DB state, ADR-0080's posture), and the return is
    framed as a positive reunion, not a retry.
  - `match_passed` (Pass on a matched candidate, ADR-0235 §5) — the company's
    pass on a pair that stands as “Matched candidates”, recorded from the
    card, the job room's band and the MCP `pass_matched_candidate` verb,
    and by the picker when a proposal from that card leaves the matched job
    unchecked. It suppresses that job only, carries no reason and no date,
    never lapses on content change, and ends only by an explicit release
    (the candidate detail page's valve, or the card's few-seconds undo) or
    by a later reasoned decline superseding it on the same seat. The pass
    leaves the pair's card standing on neither side and writes no history —
    the candidate never learns of it (product canon §3 4., §7 Pass).
  - Every registration records the kind, optional free text (the reasoned
    kinds), actor, and time; a release is available at any moment and is
    recorded the same way (releases and lapses stamp the row; a later
    decline is a new row). `match_declines.released_by` keeps who released a
    decline, although no screen shows it. A decline recorded on a job is
    that job's record: the staff who can see the job list it and release it,
    and to the rest of the staff it does not exist (ADR-0149).
- **Suppression composes into the ONE eligibility seam (`matchEligibilitySql`,
  ADR-0136), and declines gate the job→persons direction only.** The
  candidate-facing serve is never gated by an employer decline: a job
  vanishing from the candidate's side would be the only way a candidate
  could perceive a decline, and non-perception outranks symmetry. The
  refusal, being the candidate's own knowledge, gates both directions — and
  so does the candidate's compiled private-condition `reject` (ADR-0167): a rule the person wrote about postings is the
  person's own knowledge too, and like the refusal it is uncounted and
  invisible on the employer side.
  Excluded counterparts drop before the impressions write, exactly like
  every other eligibility rule — no caller parameter, no opt-out, no second
  enforcement point.
- **The reasoned record is the suppression — not the candidacy transition.**
  A `declined` candidacy transition without a reasoned decline record (for
  example from a non-web writer) keeps ADR-0136's behavior: immediate
  release, no suppression. The web decision surfaces always register the
  reason; the choke composes both writes in one transaction. A decline
  recorded on the agreed-terms seat (ADR-0229) is the canon's record of the
  reasoned Pass and suppresses nothing: `match_declines` carries
  `agreement_id` with `job_id` NULL, the eligibility seam keys on jobs and
  never reads it, and the pair's job stays declinable on its own seat.
  The employer decline reads the same across the two seats; only its reach
  differs.
- **Re-entry is always annotated; other jobs are never suppressed.** When a
  previously declined pair re-enters a serve, the surface carries one line —
  prior reason plus what changed (cause-grade: profile changed, job changed,
  the named date arrived, or explicitly released). The line is drawn from
  the declines its reader may be shown: one recorded on a job that reader
  cannot see annotates nothing for them (ADR-0149). Matches on the
  organization's OTHER jobs are never suppressed by a job-scoped decline;
  they carry one context line ("declined before on job X"), never a history
  inventory (ADR-0136's line discipline).
- **Four axes, fixed:** consent (ADR-0067) widens what an organization may
  SEE; the disclosure gate filters every read; the refusal and the decline
  gate whether the engine PROPOSES. None of the four implies, satisfies, or
  modifies another. Negative verbs and suppression state never notify and
  never cross the realm boundary (ADR-0084's counterpart-negative rule,
  extended to decline reasons and cooling state).

## Alternatives considered

- **Expressing the refusal as consent withdrawal** — rejected; consent is
  the disclosure-level axis. Conflating them makes "my data may be seen, but
  do not match me" inexpressible, and would drag matching preferences into
  the consent stream.
- **Expressing the refusal as an `interests` negative verb** — rejected; the
  interest ledger is per person×job pair signal capture, not an
  organization-keyed standing preference with a revocation history.
- **Recording decline reasons on the candidacy-transition capture stream** —
  rejected; capture is append-only, partitioned, FK-less and free-text-averse
  by design, and a suppression needs a mutable, releasable, erasable row.
- **Gating the candidate-facing direction on employer declines** — rejected;
  the disappearance of a job is an observation channel for exactly the fact
  that must stay imperceptible.
- **Judging "the reason no longer applies" with an LLM** — rejected;
  matchwire's LLM decides nothing about who is served to whom, and a
  deterministic scoped comparison plus an honest re-entry annotation lets
  the humans judge.
- **Version-number pins (any profile/posting save re-admits)** — rejected;
  unrelated edits would trigger premature re-entry and make "the reason
  lapsed" a lie. The comparison is scoped to matching-relevant content.
- **A scheduled job that re-admits timing declines** — rejected; a date
  comparison at serve time needs no timer, no worker, and cannot be missed.

## Consequences

- All serve paths inherit both rules at once through the seam; results may
  under-fill their limit (accepted, as with every eligibility rule).
- The exclusion breakdown gains a counted `declined` arm (organization's own
  bookkeeping) while refusals stay uncounted by design — the two silences
  differ deliberately, and the count mirror must be maintained by hand as
  ADR-0136 already requires.
- A declined candidate stays away for as long as the reason stands — and
  returns with the reason and the change on display, so a decline stops
  being amnesia and starts being memory.
- Candidates gain one settings surface with real teeth and zero counterpart
  visibility; employers gain release valves they can operate at any time.
- The four-kind vocabulary is closed and additive-only; a fifth kind is a
  revision of this ADR, not a flag. The decline form and the `declined`
  candidacy transition take only the three reasoned kinds
  (`MATCH_DECLINE_REASON_KINDS`); `match_passed` has its own two doors.
- Non-web `declined` transitions suppress nothing until they carry a reason
  — a deliberate gap kept honest by the web surfaces always registering one.
