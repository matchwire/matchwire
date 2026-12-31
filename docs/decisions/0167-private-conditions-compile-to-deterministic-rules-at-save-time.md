# 0167 — Both parties' conditions compile to deterministic rules at save time — candidate relax/reject, employer reject only

Status: Accepted (2026-08-13); revised in place 2026-09-06 — the decision now covers
BOTH parties: an organization's job conditions compile through the same save-time seam and the
same shared predicate vocabulary, with ONE effect (`reject`), read against the candidate's
REGISTERED preferences, and a `protected` sentence refused rather than stored

## Context

A candidate's private conditions are free-text intent (“For engineering roles, annual pay of JPY 8,000,000 is acceptable”) that the
structured frame cannot express, and a hiring team's screening conditions are free-text intent about a
posting (“Exclude anyone seeking over JPY 15,000,000 annually”) that the posting's structured fields cannot express
either. ADR-0093 (revised after the labor bureau's oral guidance) pins the legal line at the judging
subject: the service's own AI deciding fit is employment placement, each party's own AI deciding is within the
recruitment information provision notification. matchwire's LLM therefore issues no judgment that takes effect toward the
counterpart — not at matching time, not per pair. Yet a condition a party wrote in words has to reach
matching somehow, and the alternative of asking the person about every job it might touch buries them
under confirmations their own written rule already answers. The product canon (§2) asks for the same form
on both sides: the hiring team registers its conditions the way the candidate registers private
conditions, and matching reads registered conditions only — never a criterion derived from the job's
text.

## Decision

Split the lane in two at save time — translation by LLM, execution by machine — for BOTH parties, with
one row shape and one predicate vocabulary:

- **Compile once, at save.** Each condition is one row (`candidate_private_conditions` for the person,
  `job_conditions` for the organization's posting). When a row is added, a single LLM call classifies it
  into a closed vocabulary (`auto` / `protected` / `unsupported` / `subjective` / `ambiguous`) and —
  exactly for `auto` — emits a rule in a closed, Zod-enforced structure whose predicates
  (`conditionRulePredicateSchema`: occupation, remote, employment type, location, annual salary) are
  SHARED by identity. Translation is faithful or abandoned: anything the vocabulary cannot carry exactly
  is classified away from `auto` and shown with a fixed, catalog-only note (an unsupported condition
  reads “Unavailable for automatic processing”). LLM output never carries generated prose to any surface. Compiling is
  not a judgment: the LLM restates the party's own rule once, into a structure that party reads and can
  switch off; it looks at no job, no candidate and no counterpart.
- **The two sides differ in effect and in reading.** The candidate's rule reads a POSTING's deterministic
  fields and has two effects: `relax` (weaken one frame axis, optionally scoped) and `reject` (exclude
  the job from matching — at the one eligibility seam in BOTH directions, `privateConditionRejectSql`,
  uncounted and invisible on the employer side). The organization's rule reads the CANDIDATE's
  registered preferences and has ONE effect, `reject` — the person is dropped from that job's serve at
  the same seam in the job→persons direction ONLY (`jobConditionRejectSql`), and counted on
  the employer side as the staff's own rule (`job_rule_hit`); the candidate-facing serve is never
  gated by it, because a vanishing job would be the observation channel for the organization's private
  condition. No employer-side `relax`, because a privately widened acceptance would widen
  what candidates are shown and let them infer an undisclosed latitude (the disclosure line, product
  canon §6). The `remote` predicate reads the two sides differently by the shape of their data: against
  a posting it is an exact match on the single `remote` value; against a candidate it is CONTAINMENT
  of the desired office-frequency range in the named modes' intervals (`REMOTE_MODE_LEVEL_RANGES`) —
  “People seeking fully remote work” is the person who takes full remote only, never everyone who could accept
  it. A candidate's non-`auto` row is saved and logged as a compile residue (fragment + kind +
  concept tags — the promotion pipeline's raw material). The tags are kept in that log only, and the
  organization's classifier returns none. An organization's rule holds its predicates and no effect
  field, because rejecting is its only effect. An organization's `protected` sentence is never
  saved: the deterministic prohibited-criteria lint (ADR-0146) runs before the LLM and a `protected`
  answer refuses the whole save, because the person's words about their own attributes are theirs to
  keep while an organization's attribute condition must not exist as a row.
- **Execute deterministically, always.** An enabled relax rule loosens one condition of the candidate's
  frame, and only for the jobs that definitely meet every predicate of the rule's scope. A rule with no
  scope loosens it for every job. The frame query tests the scope for each job (`framePredicates`), so the
  scan of all jobs and the fan-out of one published job give the same answer. When a job misses two
  conditions, each needs its own rule, and each rule's own scope must hold. Predicate evaluation is
  three-valued. An unknown — an undisclosed posting field, an unregistered candidate preference — never
  fires a rule in either direction, so the candidate's normal conditions judge a job that does not disclose
  a field the scope asks about. A scope reads a posting as a `reject` rule does: a posting for a whole
  country overlaps each of its regions, one of several places is enough, and a salary range is read by its
  upper bound. A definite candidate `reject` drops the
  pair at the ONE eligibility seam (`matchEligibilitySql`, ADR-0136) in BOTH directions — read in SQL as
  `privateConditionRejectSql`, the twin of `rejectRuleOutcome` pinned equivalent by a db-int matrix and
  property suite — and the employer sees “Cannot propose” with no reason; a `relax` widens
  what matches inside its scope; a definite employer `reject` drops the candidate from that job's serve at the same seam
  (`jobConditionRejectSql`, the twin of `judgeCandidateAgainstJobConditions`, also checked for equivalence),
  and the same “Cannot propose” reaches the employer when their own rule is the reason. No LLM runs at
  matching time, and the matching path reads registered conditions only — the brief-derived criteria and
  fit reports are a summary the staff reads, held off the SCANNED modules of that path by a standing
  source walk (`matching-reads-registered-conditions.test.ts`) whose own two lists are kept from going
  stale by a repo-wide census in the same file — a census over the SPELLING of exported names and
  table names, not over reachability.
- **The owner owns the switch.** Rules execute only while their row is enabled; a row created by a future
  reclassification sweep must arrive disabled. Because the acting rule is the party's own deterministic
  setting, every exclusion and relaxation is matching over registered conditions, not a judgment by
  matchwire — and matchwire never sends Express interest, declines, or replies for anyone on a rule's behalf.
  Everything uncertain leaves the rule unapplied.

## Alternatives considered

- **Runtime LLM judgment over free text (the retired judge lane)** — puts matchwire's LLM in the judging
  seat toward the counterpart, the exact line ADR-0093 draws, for a nightly call per pair whose output could
  never be more than an opinion.
- **Blanket consultation for every condition holder** — honest but self-defeating: the person wrote the rule
  precisely so it would act; a seat per pair reduces matching to a notification feed.
- **Structured form input instead of free text** — rejected earlier: long-tail conditions lose
  their only expression channel; free text plus honest classification keeps the door open and the residue
  log tells us which structures to build next.
- **LLM emits SQL or open-ended predicates** — unbounded vocabulary defeats review and the disclosure line;
  a closed rule structure is checkable, diffable, and cheap to prove monotone.
- **A second predicate vocabulary for the employer side** — a copy drifts on its first edit and pays the
  strict-grammar lesson twice; sharing the predicate schema by identity keeps one vocabulary with two
  evaluation targets.
- **Employer-side `relax` (private salary latitude used in matching)** — widens the candidate-facing
  presentation on an undisclosed basis; deferred until a job→persons-only form is shown to cross no
  disclosure line.

## Consequences

- Conditions become auditable on both sides: every exclusion (“Cannot propose”, a dropped candidate) and
  every relaxation traces to the owner's own row and a deterministic evaluation, never to a model's
  opinion.
- The two classifiers are the only LLM touchpoints — each evaluable as a golden-dataset lane; the engine
  stays property-testable (a relaxation never reaches a job outside its scope; unknown never fires; an
  unregistered preference never rejects).
- The closed vocabulary will lag real needs by design; the candidate residue log (concept-tag
  frequencies) is the growth queue, and extending the vocabulary is a reviewed schema change, not a
  prompt tweak — shared by both sides at once.
- Nobody is asked about an unknown. A posting that leaves a scoped field blank and misses the normal
  conditions is not matched, even if it would have met the scope. The alternative, treating an unknown as
  inside the scope, would apply the relaxation to jobs the person did not name.
