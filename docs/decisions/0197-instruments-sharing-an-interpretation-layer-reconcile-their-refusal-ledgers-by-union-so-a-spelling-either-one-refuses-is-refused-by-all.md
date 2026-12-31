# 0197 — Instruments sharing an interpretation layer reconcile their refusal ledgers by union, so a spelling either one refuses is refused by all

Status: Accepted (2026-08-27)

## Context

ADR-0190 moved fail-closed out of the reader and into two layers beneath it: a
PARSER that refuses text which is not the formal language at all, and an
INTERPRETATION layer that refuses text the parser reads but the instrument
cannot map onto its domain. It also recorded that the residue does not vanish —
it moves, and lives in a named ledger per instrument.

Two instruments reading the same input therefore end up with two ledgers, and
nothing makes them agree. They drift, because each ledger grows only when
somebody working on THAT instrument meets a shape it cannot read. The drift is
invisible from inside either one: each is green on its own inputs, and neither
is in a position to notice that the other refuses a spelling it accepts.

The drift is measurable from outside. Planting one YAML merge key (`<<`) in a
job body of a workflow that both instruments read, before the ledgers were
reconciled:

    required-context walk   exit 1 / 31 tests / pass 13 / fail 18
    install-pins walk       exit 0 / 55 tests / pass 55 / fail  0

One directory, one legal spelling, opposite polarities. This was the second
instance of the shape rather than the first: the same pair had already been
found disagreeing about a quoted YAML escape, and that disagreement was recorded
in a comment inside one of the two instruments — a record with no mechanism
behind it, which is why a second instance could arrive.

What makes this a decision rather than an application of ADR-0190 is the
direction of the question. ADR-0190 says where a refusal LIVES. It does not say
what happens when two instruments that share an input disagree about whether a
shape is refusable, and the answer to that is not derivable from it: both "align
to the stricter side" and "align to the looser side" are consistent with every
sentence ADR-0190 contains.

That distinction was not obvious. The unit that reconciled the first pair of
ledgers shipped with an explicit decision NOT to write an ADR, reasoning that
the reconciliation rule was already implied. An independent review held its
approval and named the gap — ADR-0190's text covers each instrument keeping its
own ledger, not reconciling ledgers across instruments — and that objection is
what established the need for this record.

The durable half of that is the failure mode rather than the episode. An
existing ADR is the cheapest thing to lean on when judging whether a decision is
new, and leaning on one without checking its SCOPE is how a cross-cutting rule
ends up recorded nowhere: the citation feels like coverage because the cited
document is about the same subject, and nothing in the citation announces where
its text stops. The check that separates the two is whether the OPPOSITE of the
new rule would also be consistent with the cited text. If it would, the cited
text does not decide the question, and a new record is owed no matter how
closely related it reads.

## Decision

When two or more instruments read the same input and share an interpretation
layer, their refusal sets are reconciled by **union**: a spelling that ANY of
them refuses is refused by ALL of them. A shape only one instrument could
previously read stops being read by every instrument, and the shared refusals
live in one module that each instrument imports.

The rule is a TARGET each shared layer is brought to, not a property that
adopting it confers retroactively. A pair can share one reading and still
diverge on another, and a divergence is closed only where it has been MEASURED
and moved. So what an instrument keeps locally is "the rows nothing else refuses
yet", never "the rows it alone can refuse" — the second is what the rule aims
at, and writing it down without a measurement behind it is the same overclaim
this decision exists to prevent.

The union direction is the whole content of the rule, and it is chosen against
the looser alternative for one reason: aligning down means an instrument that
was refusing a shape it cannot interpret starts walking past it silently. That
is the failure mode this repository keeps paying for — a green that testifies to
nothing except that nothing threw. A refusal one instrument makes is evidence
that the shape is not interpretable; the instrument that reads it anyway is
guessing, and a guess that agrees with the runtime by luck is indistinguishable
from one that does not.

**Sharing is proven by mutation, never by identity.** The claim is not that the
instruments call the same function; it is that breaking one shared refusal turns
EVERY sharing instrument red. Reconciling the pair above and re-planting the
same merge key moved the second instrument from `exit 0 / pass 55` to
`exit 1 / fail 16`, and each of five separate mutations of the shared ledger —
removing the parser refusal, removing the merge-key refusal, removing the
job-id refusal, deleting one ledger row, emptying the ledger — turned all three
lanes red. The union is worth nothing if a mutation can survive in it, so the
mutation table is the deliverable and the shared import is only how it is
achieved.

**Domain-specific judgements are out of scope and stay per-instrument.** Only
the structural question — can this input be interpreted at all — is shared. What
each instrument then DERIVES from a structure it can read is its own: in the
motivating pair, one instrument reads a check-run name and the other reads line
spans, and neither concept exists for the other. Sharing a judgement that one
side cannot use would import a decision it has no proposition to falsify, which
is the test for whether something belongs in the shared layer.

## Alternatives considered

- **Align to the looser side — drop the refusal the strict instrument makes.**
  Simpler, and defensible on the narrow ground that the permissive reading
  matched the runtime for the shape that motivated this. Rejected because it
  buys that simplicity by making an instrument proceed silently on input it
  cannot interpret, and because "it happens to agree with the runtime" is a
  property of one measured shape, not of the class. The strict reading is
  insurance whose premium is a refusal message; the loose reading's premium is
  a silent wrong answer.
- **Leave each instrument its own ledger and reconcile by review.** This is the
  state the decision replaces. Rejected on measurement: two instances of
  divergence were found in the same pair of instruments, the first was recorded
  only as a comment, and that record did not prevent the second. A rule enforced
  by nobody is re-litigated or quietly broken.
- **Share the whole reader, including what each instrument derives.** Rejected
  because it hands an instrument decisions it cannot use — the check-run-name
  semantics are meaningless to a walk that counts line spans. Measured on the
  motivating pair: planting a matrix strategy leaves the line-span instrument
  green in every arm, because it holds no proposition a matrix could falsify.
  A shared predicate cannot close a hole that only one side can even express.

## Consequences

- A spelling that one instrument refused and another read becomes refused
  everywhere. That is a behaviour change at every consumer of the shared layer,
  and it is fail-closed: the newly-refused input stops being judged instead of
  being judged wrongly.
- Reconciling ledgers can carry MORE than the refusal that motivated it. Routing
  one instrument's reader through the shared one also moved a refusal it
  previously made only on some code paths onto all of them. Describing such a
  change as "one new refusal" is wrong by default; the diff has to be read for
  the full set.
- The shared module must not be a test file and must import no test runner, or
  every consumer becomes a test. Its own guard has to derive the importer set
  from real imports rather than declare it, and that guard is worth building
  carefully: the one written for the motivating pair was defeated fifteen ways
  across five review rounds before it was moved off hand-written text matching
  and onto a real parser.
- Each instrument's ledger stays readable on its own: it names the shared ledger
  as canon for the rows that moved. The shared ledger is pinned by identity
  once, in the suite of the module that holds it (ADR-0264 rule 4), and each
  sharing instrument's suite witnesses every row its walk can reach as a
  refusal it reports — so every sharing lane that can reach a disabled refusal
  turns red on it, which is the mutation table above, and the one pin turns
  red on a deleted row.
- Adopting the rule does not finish the reconciliation, and the first
  application is the proof. It moved the structural READER's ledger and left the
  pair's VACUITY predicates divergent: one instrument answers "does this declare
  jobs at all" by a union of a structural read and a textual one, the other by
  the textual one alone, so three legal spellings of the key (`"jobs": {}`,
  `jobs : {}`, `'jobs': {}`) are refused by the first and read by the second.
  Measured with the shared reader already in place. A residue found this way is
  filed and named rather than absorbed into the claim — which is the whole
  reason the union is stated as a target with measurements behind it rather than
  as a finished state.
