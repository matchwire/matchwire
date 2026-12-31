# 0230 — Permanent documents name a retired identifier in a code span, the guard reads the claim off its predicate and the identifier's existence off parser tokens, and a shrink-only ledger names the part that retired

Status: Accepted (2026-09-09)

## Context

An ADR, `docs/domain-conventions.md`, a README or a docs page that writes that
a feature "is retired" or "does not exist" while the feature is still in the
source hands the reader the opposite of the implementation, with the
document's own tense as the warrant. The subject rule (ADR-0226) checks who
a sentence says negotiates. Its design left a second question open because
answering it requires scanning different files. When the document says an
identifier is gone, does the source still use it? This decision covers that check.

The first proposal flagged sentences containing both a negation and a
backticked identifier. The comparison used the tree at the time of this
decision and a copy restored to just after the corrections to the ADRs and
product documentation. Those changes listed 23 identifiers the prose
"no longer describes as true". The detector flagged 249 sentences in the
first tree. Requiring the two terms to be within twelve characters reduced
that count to 51, with 37 in the restored tree. None of those sets included
any of the 23 identifiers. A phrase such as "there is no hosted agent
loop" names a feature. A reader of code spans cannot infer its identifier.
Of the 51 sentences that did turn red on it, 43
are local absences ("no `updated_at` column", "carries no `forbid_mutation`
trigger") whose column exists on another table, and the rest are the design
options an ADR's Alternatives section rejects by name. Anchoring on the
predicate instead — "`X` is retired", "`X` does not exist", "removed `X`", 「`X`
は退役」「`X` を廃止」「`X` 已移除」 — leaves ten sentences today, eight on the
restored tree, and five of them turn red on a grep over the source: one
(`hasAssessableProfileMaterial`, ADR-0151) because the name survives only in a
comment, so the document is right and the grep is wrong; four because the
sentence retires a PART ("the employer arm of `express_interest` is gone",
"removed the `listJobInterests` scope-resolver wiring"), and the shape of those
four is the shape of the anchors' constraints.

## Decision

**A claim is anchored on its predicate and its identifier is a code span.** A
sentence is an absence claim when a code span whose text has the shape of an
identifier sits directly in one of six forms — English "is/are/was/were
(now|already)? retired|removed|gone|dropped|deleted", "does not exist", "no
longer exists", "is no longer present|there|registered|exported|defined", and
"removed|retired|dropped|deleted (the)? `X`"; Japanese 「`X` は/が/も (もう)?
無い|存在しない|退役|廃止|削除」 and 「`X` を 退役|廃止|削除|落と|消」;
Chinese 「`X` (已)? 退役|移除|删除|废弃|不存在」. The constraints are part of
the grammar: `of`/`on` in the two words before the span and a place after the
predicate ("from every input") mark a part or a location; a hyphenated verb
("since-retired") is an adjective; a noun after the span ("the `X` wiring") is
a part. A bare negation ("no `X`", 「`X` を持たない」), a rejected design option
("`X` — rejected"), a sentence inside a code block, and a code span that is not
an identifier (a phrase, a reference such as `ADR-0226`, a path) are not read, and the self-test
pins that silence.

**Existence is a parser's token, not a grep hit.** The source set — `apps` and
`packages`, `.ts` `.tsx` `.mjs` `.cjs`, minus tests, e2e helpers, `testing/`
directories, migrations and build output — is read once per tree through the
shared `js-source-view.mjs` reader (ADR-0190, ADR-0206), and an identifier is
present when an identifier token or a string literal equals it, or a source
file's base name is it. A comment, a regular expression and a template with
substitutions carry no token this reads. A file the parser refuses is a
reported violation, never a skip (ADR-0197).

**Prose is read through the document's own grammar.** micromark with GFM for
`.md`, with MDX for `.mdx`; code blocks, HTML, ESM, expressions and JSX tags
are blanked to whitespace of the same length so that line numbers survive; a
code span keeps its backticks. The sentence cut and the sentence digest are
the subject rule's two functions and nothing else is shared: scan set, grammar
and ledger are this instrument's own, and its self-test pins by identity the
lists that scope each walk, the floors and the grammar's shapes.

**The convention pulls prose negations into reach.** `docs/domain-conventions.md`
now asks a permanent document that records a retirement to name the identifier
in a code span, in one of the forms above. For example, the guard cannot
infer `hasAssessableProfileMaterial` from "the check for profile material".
A dictionary would need separate maintenance. Naming the identifier lets
the guard check the claim directly.

**A shrink-only ledger freezes only a partial retirement.** A row names the
carrier, the sentence's ordinal and digest, the identifier, the PART that
retired and a reason. The guard cannot add a row; a row whose digest drifts is
red; a row whose sentence stopped claiming, whose carrier vanished, or whose
identifier left the source (the sentence became true) is dead and red; a row
whose part is empty or is the identifier itself is refused — the ledger is not
a lane for a wrong tense. The rows it holds are sentences that retire a part
of an identifier the source still spells, and the self-test plants rows to
prove the four directions rather than reading the ledger's own state as proof.

## Alternatives considered

- **The issue's detector as proposed** (negation marker and identifier
  co-occurring). 249/51/37 reds, none of them the 23 identifiers it was
  written for, and a ledger born with dozens of non-claims. Rejected, by
  measurement.
- **Add the reading to the subject rule.** Different scan set (ADRs are the
  subject rule's exclusion), different verdict, and each instrument's identity
  pin would fire on the other's change. The original design of the subject
  rule therefore excluded this check.
- **A hand-kept dictionary from feature names to identifiers.** Written at every
  retirement, forgotten silently. Rejected in favour of the convention.
- **Existence by grep.** Reads a comment as a live name, so a correct record
  (`hasAssessableProfileMaterial`) turns red on it. Rejected.
- **Read "no `X`" and 「`X` を持たない」.** 43 of 51 are local absences the
  machine cannot place. Declared unread instead.
- **Tests, e2e helpers and migrations in the existence set.** A retirement
  sweep spells the retired name as a banned token; a migration keeps it as a
  DROP; a correct record would turn red on both. Rejected.
- **A language model.** The PR gate is deterministic and offline. Rejected.

## Consequences

- A permanent document that says an identifier is gone is red while the
  identifier is in the source; the fix is the sentence's tense, or a ledger
  row naming the part that retired. Every anchored claim in the tree is
  either true of the whole identifier or carried by such a row.
- Retirement prose written to the convention — identifier in a code span,
  predicate from the six forms — is checked mechanically from the day it is
  written; prose that names a feature without its identifier is a declared
  limit, not a silent green, and the convention is the lever on it.
- The guard's test runs it over the real tree in `pnpm test` and in CI; it
  reads 1,170 source files through the parser in about a second, and its
  self-test runs on a copy of the scan set so it never edits the tree.
- The `.sql` file under `packages/db/paradedb` and `package.json` script names
  are outside the existence set; a claim about either is judged as absent.
  Declared, and pinned by the self-test as a limit rather than a coverage.
