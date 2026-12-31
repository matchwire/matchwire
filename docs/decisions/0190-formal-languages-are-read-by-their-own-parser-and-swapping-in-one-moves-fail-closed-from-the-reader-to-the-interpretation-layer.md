# 0190 — Formal languages are read by their own parser, and swapping in one moves fail-closed from the reader to the interpretation layer

Status: Accepted (2026-08-23)

## Context

Several `pnpm check` instruments answer questions about `.github/workflows/`
that only a structural reading can answer: which jobs exist, what check-run
name each emits, which job owns a `run:` line, what permissions it holds. They
answered them by matching lines with regular expressions.

A hand-written reader for a formal language does not converge. Its refusal list
grows with every legal spelling somebody writes, and each refusal is a workflow
the gate stops judging. The instrument that motivated this decision was judged
six rounds and returned twelve blocking findings; the findings of the fourth,
fifth and sixth rounds were each opened by the repair of the round before —
growth, not convergence. Seven spellings survived that process, all of them
ordinary YAML: a block scalar, a double-quoted escape in a value, a
double-quoted escape in a key, a key with no value, a body at an indent the
reader did not expect, a trailing comment, and an expression carrying a brace
pair inside a string literal.

The repository already answers this question for every other formal language it
reads. ICU MessageFormat is read by `@formatjs/icu-messageformat-parser`,
Markdown by `micromark`, HTML by `jsdom` — all three declared in the root
`devDependencies`, and all three imported by a script in the same `node --test`
lane as the workflow instruments. YAML was the one formal language still read by
hand, and the belief that this was a standing preference for zero dependencies
does not survive contact with that list. One instrument does argue for
zero-dependency testing, and it scopes the argument to itself: those tests stay
dependency-free because the script they guard is.

Swapping in a parser is not free of risk, and the risk runs the opposite way
from the one it removes. A hand-written reader fails CLOSED by accident — it
cannot read a spelling, so it throws. A parser fails OPEN by design: it is built
to read whatever it can. A swap that only deletes the refusals therefore trades
a growing list of false alarms for a silent one of missed judgements.

## Decision

**A formal language this repository reads programmatically is read by that
language's own parser, not by line regular expressions.** Where no parser is
already present, declaring one is the ordinary cost of reading the language, and
it is declared where the reader lives.

Three things follow, and the second is the one that makes the swap safe.

1. **The dependency is declared, not avoided.** `yaml` joins the root
   `devDependencies` beside the ICU, Markdown and HTML parsers already there.
2. **Fail-closed MOVES; it is not dropped.** Refusals split across two layers
   that must both stay loud. The PARSER refuses text that is not the language —
   bad indentation, a tab as indentation, a duplicate key. The INSTRUMENT
   refuses a document that IS the language but whose shape it cannot map onto
   its own domain: a job id that is not a string, a body that is not a mapping,
   a value of a type it cannot compare. That second set is kept as an explicit
   ledger in the instrument, each entry carrying a test that watches it fire,
   and the ledger claims to be a list of what was measured rather than a proof
   that nothing else exists. What no longer exists is the third kind: refusing a
   document because of how its YAML is SPELLED.
3. **Conversion happens on contact.** Instruments move to the parser as they are
   next touched, not in a sweep. A sweep would rewrite several unrelated
   detectors at once with no per-instrument evidence that its verdicts did not
   move.

A parser closes only what the parser reads, and the scope of that claim is
narrower than it looks. Reading YAML says nothing about the languages nested
inside it: a scalar may carry a GitHub expression, and a `run:` block carries
shell. Each of those is a separate reading with its own residue, and an
instrument that reads one keeps its own ledger of what it does not reach. So a
swap of the YAML layer closes YAML residue and closes nothing else — the shell
residue of the supply-chain sweep is unchanged by it, line for line.

Any swap of this kind carries the same obligation of evidence: the verdicts of
the converted instrument over the real tree are compared before and after, and
the comparison is reported. A conversion is a change of reader, not of
judgement.

## Alternatives considered

- **Keep the hand-written readers and teach them each new spelling.** Rejected.
  The cost is measured, not projected: six review rounds and twelve blocking
  findings on one instrument, with the later rounds' findings opened by the
  earlier rounds' repairs. The saving it buys is measured too, and it is
  nothing: the parser has no transitive dependencies, is already resolved in the
  lockfile as a transitive dependency of the build toolchain, ships its own
  types, and is ISC-licensed — so declaring it adds no bytes to an install. What
  this alternative was right about is the fail-closed posture, which is why
  point 2 above exists rather than a plain deletion of the refusals.
- **Commit a generated JSON snapshot of the workflows and read that.** Rejected:
  the generator needs a YAML parser, so the dependency does not go away, and the
  repository gains a drift gate that can only fail in a new way.
- **Use a YAML reader built into the runtime.** There is none.
- **Validate the workflows against the Actions schema instead.** A different
  question, and one already owned by actionlint and zizmor in the workflow-lint
  lane. Schema validity does not answer which job emits which check-run name.

## Consequences

- Legal YAML stops being a reason for an instrument to refuse a workflow, so the
  gate judges spellings it used to skip. Two of those spellings were measured
  taking a job out of the required-context set, or letting a cancelling one in,
  with every assertion green.
- One refusal is newly available and was never reachable by hand: a duplicate
  key. Two `name:` keys in one job used to resolve silently to the second.
- The READER shrinks and the FILE grows. The hand-written reading a converted
  instrument carries falls to a handful of calls, and a reader duplicated across
  two instruments shrinks to one call in each — so a follow-up that would have
  extracted it into a shared module is correspondingly weaker, since what was
  worth sharing becomes a single line. The FILE gets longer, not shorter,
  because every refusal that survives the swap now needs a test beside it and
  every spelling the swap closed needs one too — measured on the conversion
  this decision ships with, where the reader shrank while the file grew by a
  few hundred lines, almost all of it witnesses. Anyone budgeting a conversion
  by diff size should budget for that, not against it.
- Renovate gains one more row to keep fresh. That is the whole ongoing cost.
- The residue moves rather than vanishing, and lives in two named ledgers per
  instrument: the shapes it refuses to interpret, and the nested languages it
  does not read.
