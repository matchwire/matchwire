# 0146 — The job-brief legal lint is a deterministic conservative counsel-pending fixed lexicon enforced at the one save choke

Status: Accepted (2026-08-02)

## Context

The per-job private brief is the employer's judgment material — four
free-text fields (five until the outreach-guidance field retired,
ADR-0195) read only by the organization's staff and their own
MCP-connected AI. Free text means an
employer can write criteria the law forbids using at all: “35歳以下” (35 or younger),
“Reject foreign nationals”, “Reject anyone with a history of leave”. The UX-audit adjudication
requires these to be rejected AT SAVE TIME with a stable refusal — the
audited real-world environment accepted them as unvalidated free text, and
matchwire must make the count of protected-attribute criteria reaching
storage structurally zero.

Two LLM readers of the brief already ship, and neither refuses: the
save-time sufficiency guide's advisory point ② (Prohibited criteria — LLM,
never blocking), and the criteria derivation behind the staff-facing fit
report, whose prompt treats a protected-attribute clause as NOT WRITTEN —
the same stance as this lexicon, pinned by its golden lane — and whose
output stays a summary only the staff read (canon §4): never sent to the
candidate, never matching fuel. Matching runs over the registered
structured conditions only, and the brief is read as written by the staff
and their own AI. What was missing is the blocking layer. The legal posture is
ADR-0093 (assumption 3): no protected-attribute or near-proxy screening,
fixed conservatively pending counsel verification, correction
direction always relaxation.

## Decision

Prohibited-criteria linting of the private brief is **deterministic,
conservative, counsel-pending, and enforced at the ONE write choke** —
never an LLM judgment, never advisory, never bypassable per save.

- **Deterministic lexicon, one canonical vocabulary.** The gate is a fixed
  list of regex entries (`JOB_BRIEF_PROHIBITED_ENTRIES`,
  `@matchwire/schema`) over a closed category vocabulary
  (`JOB_BRIEF_PROHIBITED_CATEGORIES`: age / gender / nationality_ethnicity /
  religion / disability / illness / family_marital / pregnancy / union /
  political / origin) that is 1:1 with the protected-attribute enumeration
  the advisory guide's prompt shares — the lexicon's categories are the
  canonical copy of that enumeration. Matching runs over NFKC + casefold
  normalized text; patterns are criteria-shaped (predicate suffixes,
  compound-word guards), and a bare noun is banned only where the word is
  unambiguous.
  Each entry carries a machine-stable id, a proxy flag, and a one-line
  statutory grounding (Equal Employment Opportunity Act Article 5 / Labor Policies Comprehensive Promotion Act Article 9 / Employment Security Act Article 5-5
  and related guidance). no restriction-style affirmations (any nationality …) are banned too: the
  attribute is not a criterion axis in any wording, so naming it even to
  waive it only smuggles vocabulary back in.
- **Enforced on the document about to be stored, at the one choke.**
  `saveJobBrief` (the ADR-0101-registered single writer) runs the pure lint
  fold right after the contract parse; a violating document throws a typed
  error carrying the violations and writes nothing — no brief row, no
  version row. A whole document handed to the choke is judged BEFORE the
  transaction opens, with no DB contact and so no existence oracle. A
  document made by editing the stored one (the import apply, which adds to
  one field of the brief read under the job's row lock) does not exist
  before that locked read, so it is judged inside the transaction, which
  then rolls back. Every entry path —
  manual editing, import apply, duplication, MCP, seeds — passes the same
  gate by construction; surfaces map the typed error to a stable,
  template-fixed refusal that quotes the writer's own text (the author is
  the recipient, so the stable-non-leaky oracle concern does not apply).
- **Blocking is lexicon-only; nuance stays advisory.** Paraphrase and
  euphemism detection remains the advisory layer's job (non-blocking) — the
  block layer never bets on single-handed completeness, so no LLM enters the
  gate and no new eval lane is created.
- **No runtime bypass; three-step false-positive relief.** There is no
  per-save override. A legitimate requirement is always expressible
  without attribute vocabulary (statutory minimum age for night work → “night work
  must be possible”): relief is (1) pattern shape — must-pass pins in the
  contract tests keep real legitimate texts (障害対応 (incident response), 健康保険完備 (full health insurance),
  平均年齢 (average age), seed/e2e fixtures) saveable; (2) rewrite guidance — the
  refusal names the field and the matched expression so the writer
  restates the business requirement itself; (3) lexicon governance — an
  entry that persistently blocks legitimate criteria is narrowed or
  dropped by a reviewed revision recording counsel's finding. The
  correction direction is relaxation ONLY (ADR-0093's stance); entries
  may narrow or disappear, and the counsel review package
  carries the lexicon-validation question.

## Alternatives considered

- **LLM-judged blocking** — catches paraphrase, but the same document
  intermittently passes or fails, every save costs latency and money, and no
  test oracle exists for a "stable refusal". Nuance already has a
  non-blocking home in the advisory layer. Rejected.
- **Warn-and-save (soft lint)** — directly contradicts the adjudicated
  requirement (block at save; zero prohibited criteria reach storage);
  the soft layer already ships as the guide. Rejected.
- **Maximalist bare-noun lexicon** (ban 年齢 (age), 健康 (health) and 障害 (disability) as words) — catches
  more paraphrase but false-positives real seed data (discussion of disability), benefits
  vocabulary (health insurance, parental leave uptake), and team facts (average age), teaching
  writers to dodge vocabulary until the lint is hollow. Rejected for
  criteria-shaped patterns plus unambiguous-noun bans.
- **Per-save override ("save anyway")** — turns the legal gate into a
  speed bump and makes every refusal negotiable; the audited environment's
  failure mode was exactly unvalidated latitude. Rejected — relief lives
  in rewrite guidance and governed lexicon revision.
- **Lint only meet/decline fields** — leaves smuggling paths through the
  other free-text fields (“35歳以下なら優先” (prefer applicants aged 35 or younger)): every field is what the
  staff and their own AI read, so all fields are linted uniformly.
  Rejected.

## Consequences

- Protected-attribute criteria cannot reach `job_briefs` through any
  writer; the block and advisory layers cover write and review with one
  shared category vocabulary.
- The lexicon is intentionally broader than the statutes; some legitimate
  phrasings will be refused until rewritten. That cost is accepted and
  bounded by the must-pass pins and the rewrite escape; counsel review can
  only shrink the list, so shipped behavior never needs a walk-back.
- Adding a prohibited-criteria surface elsewhere (e.g. an org-wide default
  instruction) means calling the same lint contract — never a second
  vocabulary.
