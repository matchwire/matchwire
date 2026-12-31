---
issue: <issue URL>
status: draft # draft → ready → implementing → shipped
branch: feature/gh-<repository id>-<number>
adr: [] # ADR(s) born from this spec, if any
---

> Post a plan from this template as a comment on its issue and leave out the
> front matter. Never commit it here.
> See [Where does the plan live?](../docs/spec-driven-development.md#where-does-the-plan-live)

# <one-sentence summary>

## Context

Why now. Affected area and current behavior.
For a Sentry-caused issue (body marker `sentry:<SENTRY-ID>`), the fix PR's body
follows `docs/rules/sentry-fixes.md`.

## Goal

The smallest useful outcome, stated so that a reader who has not opened the issue
knows when the work is done.

## Non-goals

- What this explicitly does NOT do (≥3 — every blank is something the agent would
  otherwise invent).

## Behavior / Requirements

Testable units. For LLM / agent behavior use EARS phrasing: "WHEN <event> THE
SYSTEM SHALL <behavior>".

## Acceptance criteria

- [ ] Each criterion names what verifies it — a test, the typecheck, an existing
      check or `verify` — one verifier per behaviour (include edge and failure
      cases). For a behaviour the PR adds or changes, review breaks a named
      existing check to see it go red (ADR-0264).

## Neighbour-unit scan

Replace this heading and this paragraph with the output of
`node packages/harness/src/neighbor-scan.mjs`, as printed and outside any code
fence, for each seat that ran. The output carries this heading; the one-line
judgement per candidate (`notes`) and the `verdict` go in through its stdin
(`harness/.apm/skills/unit/SKILL.md` step 2).

## Design compliance

UI-touching work follows the design guideline `docs/design/README.md` — self-check
against its §13 checklist (ADR-0097). If this spec touches no UI, state N/A
explicitly instead of deleting this section.

## Product canon compliance

Name the actors and scenes in `docs/product-canon.md` that this spec touches
(for example, company staff and §3 Proposal). If none apply, keep this section
and state N/A. Review compares this declaration and the diff against the canon;
a contradiction is a blocking finding.

## Design notes (optional)

Only when non-obvious. If a durable technical decision emerges, write an ADR and
list it under `adr:` above.

## Alternatives considered (optional)

For a non-obvious design choice: the alternative(s) weighed and why this one was
chosen. Keeps an agent from silently picking one path. A durable cross-feature
decision belongs in an ADR (list it under `adr:`); this section is for local,
spec-scoped choices.

## Open questions

- [ ] Question — owner: @yuji / blocking: yes|no

## Evidence (fill in at PR time)

- tests / screenshots / logs → mapped back to each acceptance criterion.

## Research-plan variant (research-only units)

Authors of an ordinary spec delete this section. The spec of a research-only
unit (`harness/.apm/skills/unit/SKILL.md` §Research-only units) is written as the
following variant of the template above. Title it "… — research plan". At the top
of Context, declare that the unit is **research-only** (no code or document
changes; the PRD gate does not apply) and that the spec sets a **research plan**
in place of behaviour to implement. In place of Behavior, write "Research
targets and canon" (an inventory table) and "Verification method (per
perspective)". In place of Acceptance criteria, write "Structure of the
deliverables" and a table that **maps the issue's acceptance criteria** to the
plan sections that answer them. The deliverables are an audit report posted as
an issue comment (ordered by severity, with evidence paths, and with a
**"confirmed, no problem"** list so that silence is not mistaken for coverage)
and the improvement issues (one finding = one issue, `relatedTo` the parent
issue). Every tracker write
happens in the build phase; the draft phase writes nothing. State Design
compliance as N/A (research-only, no UI) and fill in Evidence at build time.
Finish the unit as [Where does the plan live?](../docs/spec-driven-development.md#where-does-the-plan-live)
says for the place that holds the plan.
