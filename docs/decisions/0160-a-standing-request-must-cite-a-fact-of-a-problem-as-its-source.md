# 0160 — A standing request must cite a fact of a problem as its source

Status: Accepted (2026-08-08)

## Context

The request engines (the candidate's Requests for you, the employer's Next step) show
standing cards that ask the reader to act. Their founding discipline — "a rule
that cannot name its source event returns nothing" — proved too weak on its
own: the candidate `rewrite_entry` rule satisfied it formally by citing the
latest profile save while its firing condition (a work summary over a character
floor with no highlights) was near-universally true, undetectable as a defect,
and unreachable-to-exit through the very action the card offered. Applying the
offered redraft saved the profile, which minted a new source event, which
invalidated the person's permanent "no" — an honest response reset its own
dismissal. The rule fired the moment the import feature wrote the summary, so
the request card was asking the person to revise text the product had itself
just authored. The threshold
had been tuned downward so that new users would see a card at all: card
presence had become the acceptance criterion.

## Decision

Three rules bind every standing request rule, in both realms:

1. **A request stands only on a citable fact of a problem.** The source event
   must be the reason the request exists — an event the reader can verify and
   that would satisfy them as an explanation ("a decline happened where the
   person had no answer"). A proxy condition that is near-universally true (a
   character count, a field the product never writes) is not a fact of a
   problem, and formally attaching an unrelated recent event does not repair
   it. No detectable fact, no rule.
2. **matchwire's draft features never file a request to revise their own
   output, absent new information.** If a generated draft is deficient, fix
   the generator. A standing card asking the reader to have the product
   revise its own fresh output is self-dealing, not assistance.
3. **Card presence is never an acceptance criterion.** "A request appears for
   a new user" is not a success condition; an empty request section over a
   complete profile is the designed quiet state (silence over a sourceless
   nudge). Specs must not tune thresholds to make cards appear.

Additionally, honoring a request must settle it: the state produced by the
card's own primary action must not re-satisfy the rule's firing condition.

The `rewrite_entry` rule is removed under these rules (its type `rewrite`, its
work-entry target, and its edit-mode deep link go with it). The rewrite seam
itself stays where intent already exists: the profile editor's beautify
control, the work-entry rewrite panel, and import review's draft cards.

The Resuming activity rule — a mobility restart after a save at least 30 days old
asked whether the work history had changed — is removed under the same
rules: the 30-day threshold cited no fact of a problem, and nobody could say
where the number came from. Its source kind `mobility_restart` is retired.
So is the After passing rule — a declined candidacy within 90 days asked for the
first unmet profile section: the decline never recorded which section went
unanswered, and the person is not shown the decline (ADR-0137), so the
card's reason asserted a fact nobody had. Its source kind
`candidacy_declined` is retired. And so is the After registration rule, which asked
anyone with a finished onboarding (or, before that, a first saved version)
for their first unmet section: a card whose existence was an acceptance
criterion, exactly what rule 3 above forbids. Its source kind
`onboarding_completed` is retired.

What remains is a fact vocabulary, not a rule table: every standing request
is ONE fact the person can add, and the seven facts are the whole set — the
skills section is empty, the desired salary is unset, a listed skill carries
no proficiency where a posting sets a floor, the language / education /
certificate section is empty while a posting requires that axis, and a
conversation question nothing in the profile answers. Each fact is equally
the one deterministic rule that detects it, so the key is still named
`ruleKey` and its values are the facts. The source of a section fact is the
record that matchwire read a posting while that section was empty; the
source of a requirement fact is the posting's structured requirement the
profile left unanswered; the source of a question fact is the message. The
request's identifier is the fact itself — the section's id, the normalized
skill name behind a proficiency prefix — never the assessment's time, the
posting or the message: however many postings record the same fact there is
one card, whose source line names the newest posting and counts the rest; a
“none” answer holds for the fact, whichever posting asks again; and honoring
the request settles it at read time, because the reader checks the section
against the current profile and a written fact serves nothing without
waiting for the next nightly run. Two things are deliberately never asked
for: a named required skill the person never listed, because a skill one
does not have is not a fact one can write; and a level that falls short of a
floor, because that would ask the person to change their own stated fact
(rule 2). A well-tended profile's empty request section is the designed
quiet. Each standing request is one decision of kind `fact` in the person's
decision seat: it sits beside the proposals, slots and the other decisions
on the home and `/decisions`, counts with them, and is listed for the
person's own AI by `get_patrol_digest`. Its answer stays in the person's
decision history in three faces — the fact was written (recorded by the
profile save itself, whichever door wrote it, or by the seat's inline line
for a question), “none”, “Later” — and none of the three is undone: a later
answer supersedes, “Later” returns by itself, and a written fact is the
profile's own.

## Alternatives considered

- **Give `rewrite_entry` a completion state** (content-hash source ref, apply
  recorded as resolution) — rejected: it stops the infinite loop but still
  fires once on every freshly imported profile with zero evidence of a
  problem, preserving the self-dealing and the baseless first impression.
- **Narrow the trigger** (fire only after human-authored material arrives) —
  rejected as the fix here: arrival of material is an event, not a defect, and
  the editor-side rewrite affordances already serve that moment without a
  standing card. A future rule may return only if a genuine defect signal
  exists — that investigation is separate work.

## Consequences

- Every candidate suggestion asks for a fact, so a suggestion carries no type;
  rows in `suggestion_dismissals` holding retired rule keys, or keyed on an
  assessment's time or a posting rather than on the fact, are dead data the
  reader ignores.
- New request rules must name, in their spec, the defect fact they detect and
  how the offered action settles it — and reviewers reject rules whose
  trigger is a near-tautology.
- The request section may be empty for well-tended profiles. That is the
  correct reading of "nothing to ask", not a regression to fill.
