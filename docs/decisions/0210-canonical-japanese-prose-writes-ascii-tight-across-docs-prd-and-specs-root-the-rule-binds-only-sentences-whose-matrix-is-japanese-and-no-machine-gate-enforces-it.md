# 0210 — Canonical Japanese prose writes ASCII tight across docs, prd and specs root — the rule binds only sentences whose matrix is Japanese, and no machine gate enforces it

Status: Accepted (2026-09-01)

## Context

The first pair below means “publishing recruitment PR”. Later examples keep the exact spelling of the minutes suffix, data infrastructure, recruitment information provision, analytics and reports, side job and job search intent, deletion, history and closed postings because the spaces themselves are the evidence.

Two conventions for the space around ASCII inside Japanese prose coexist in
this repository's markdown: `採用PRの発信` against `採用 PR の発信`. One side
of the question is already checked in — `docs/design/README.md` §11 (tone of voice)
forbids the space, in the same words and with the same shape of example (though
without the condition below), for UI copy in the label modules. `docs/domain-conventions.md` carries a
Japanese-orthography bullet that already declares a SCOPE (`docs/` and `prd/`,
with `specs/archive/` exempt), but for a different axis: the quantity suffix 分.
Nothing stated which side the repository was on for the space outside UI copy,
and for want of that, one spec declared its own file-level choice and referred
the question onward.

**Measurement** (2026-09-01, `origin/main`). A _boundary_ is a position on one
line where a Japanese character meets an ASCII token character (`A-Za-z0-9`,
a backtick, or `*`); it is _spaced_ when exactly one half-width space sits
between them and _tight_ when they are adjacent.

Over `specs/` (root plus archive), unmasked, which is the population the
question was filed against: 1,136 files carry at least one boundary —
787 tight-dominant, 343 spaced-dominant, 6 tied. Of the 25 most recently added
specs, 18 are tight-dominant and 7 spaced-dominant under one reading of "most
recently added"; another ordering gives 16 against 9, and the direction does
not move. The split is real and it is not closing on its own.

With YAML front matter, fenced code blocks, inline code span contents and URLs
masked out, spaced against tight boundaries per root:

| root                       | files | spaced boundaries | tight boundaries |
| -------------------------- | ----- | ----------------- | ---------------- |
| `docs/`                    | 383   | 1,625 (84 files)  | 20,257           |
| `prd/`                     | 50    | 732 (42 files)    | 5,432            |
| `specs/` root (live specs) | 4     | 1,786             | 2,669            |
| `specs/archive/`           | 1,203 | 145,161           | 406,906          |

The `specs/` root row counts the live specs only; that directory's `README.md`
and `_template.md` add one more file with a spaced boundary, 103 spaced and 62
tight. Every row is a whole directory, `docs/` included, so its 1,625 is 42
higher than the `docs/` figure used everywhere below, where the tbls-generated
`docs/db/` is held out.

These counts come from one masking implementation, and masking markdown by
anything short of a full parser is approximate: an independently written masker
lands to within a boundary or two on `prd/` and `specs/` root, and about five
per cent apart on `docs/` and four per cent on `specs/archive/`. The ratios this decision rests on are stable across
both; the absolute counts are measurements of a corpus, not constants. Two
holes in this one are known and named. A code span may carry a line ending,
which CommonMark permits — a per-line mask reads the two halves as prose and
offered up the interior of `search_job_postings("Python データ基盤",`; that one
is closed. A backslash-escaped backtick shifts the spec's code-span pairing,
because a backslash does not escape inside a code span — measured on one line,
where the prose following `` `an empty \` `` is code-span interior and reads as
prose to every regex; that one is not closed, and lines carrying it are
declined outright.

Two facts follow that the question as posed did not anticipate.

**The split is not specific to `specs/`.** The two roots the existing bullet
already claims are themselves not uniform. Declaring `specs/` out of scope
would move the question one directory sideways rather than close it: the next
reader re-runs the same investigation over `prd/`.

**A large minority of the apparent violations are not violations.** Classify
each spaced boundary by the _matrix language_ of the text it sits in — which
language the sentence is built in, against which the other supplies a borrowed
term. Across the three roots this decision claims — `docs/` without the
tbls-generated `docs/db/`, `prd/`, and `specs/` root, which is the same
population every count below uses — 1,386 of 4,204 spaced boundaries in 121
files, a third of them, sit where the matrix is English:
`keeps the product inside the 募集情報等提供 notification regime`,
`matchwire's 分析 · レポート dashboard shows hiring teams`. Those spaces are
English word spacing, and closing them produces an error. This class appears on
none of the false-positive lists the question was filed with.

The share is not merely large. It is unevenly distributed and it moves under
choices that have no right answer, which is what makes the question
undecidable rather than merely awkward. By root it runs from 224 of 1,889 in
`specs/` root (12%) through 555 of 1,583 in `docs/` (35%) to 607 of 732 in
`prd/` (83%) — a factor of seven across the three directories one rule governs.
Counting the same boundaries by paragraph instead of by physical line takes the
total from 33% to 26%, because this corpus is hand-wrapped near 80 columns, so
one English sentence yields physical lines that look Japanese. And the errors
run in both directions, which no threshold fixes: a line reading
``(`open_to_side_job` / `not_open_to_side_job`) are 副業意欲, not 転職意欲:``
carries more Japanese characters than Latin letters and is plainly an English
sentence.

The masking behind those counts was built at the strongest spelling available,
so that the rejection below rests on the best case for the thing being
rejected: CommonMark-conformant fence handling, inline code span contents
blanked with their delimiters kept as boundaries, autolinks, link destinations
and bare URLs blanked. It was then checked by planting — a spaced boundary
planted in front matter, inside a fence, inside a code span and inside a URL
moves neither count against the same fixture without it, while ones planted on
Japanese-matrix and English-matrix body lines and in link text all fire — so
the instrument's silence over those regions is a measurement rather than an
idle loop.

## Decision

**Tight is canonical for Japanese prose in `docs/`, `prd/` and `specs/` root.
The rule binds a sentence whose matrix is Japanese, no machine gate enforces
it, and the existing corpus is converted one boundary at a time — never by
replace-all.**

1. **Scope.** `docs/`, `prd/`, `specs/` root, with `specs/archive/` exempt as
   frozen history. That scope is the TIGHT rule's. The 分 rule sharing the
   convention bullet keeps its own narrower one (`docs/` and `prd/`); widening
   it is a separate question this decision does not answer, and the two are
   written with separate scopes so neither drifts into the other.
2. **Condition.** Where the sentence's matrix is Japanese, ASCII sits tight
   against kana and kanji. Where the matrix is English and the Japanese
   material is a borrowed term, the surrounding spaces are that sentence's own
   word spacing and stay. A rule written without this condition is wrong about
   a third of the boundaries it would reach inside its own scope.
3. **No machine gate.** The question a gate must answer is which language a
   sentence's matrix is, and scanning character classes cannot answer it. A
   green lane inside `pnpm check` is read as coverage; a lane that cannot
   decide matrix language would be read as covering a class where a third of
   its verdicts are backwards, and four in five of them in `prd/`. The
   convention absorbs the same constraint in the _writing of the rule_
   instead, which is what the condition above is.
4. **The existing corpus is converted, one boundary at a time, over exactly
   this scope.** `docs/`, `prd/` and `specs/` root are converted;
   `specs/archive/` is NOT, because the exemption above is what the archive
   means — with the one exception that a spec a change ADDS to the archive is
   that change's own new prose rather than history, and is written to the
   canon like anything else new. A replace-all is impossible here rather than merely risky — a third
   of the boundaries in scope must NOT change — so conversion enumerates
   candidates mechanically and decides each one. What that decision cannot
   settle stays as declared residue rather than being swept: the counts and the
   classes are below, and an unconverted spaced boundary in an older file is
   residue, never licence.
5. **The canon overrides file-level orthography declarations resident in
   `specs/archive/`.** An archived spec that declares its own choice is
   history, not a competing authority; the canon supersedes the claim without
   the file being touched. The one such declaration —
   the rule on the CI band premise gate — was read against this
   decision: its practice (tight) agrees with the canon, and the only clause
   superseded is its meta-claim that the choice was one file's rather than the
   repository's, which was true when it was written.

**What the conversion decided, and what it left.** A boundary was closed only
where three conditions held together: the line carries no English function
word, the line is Japanese-dominant by character count, and the Japanese at
that boundary is not an island inside English. The third is narrower than that
phrase alone suggests, and its exact shape matters to anyone re-deriving the
positions: it vetoes a boundary only when the Japanese run has an ASCII run on
its far side AND that ASCII run has another ASCII run on ITS far side. Anything
else on either far side — a line edge, or a character that is neither Japanese
nor printable ASCII, such as a full-width bracket, a Japanese full stop or an
em dash — reads as not-English, and the veto does not fire. Which condition does which work
is measured rather than asserted, by dropping each one and re-running over the
same scope:

| rule                               | closed | in `prd/` | closes `separate 削除 right` |
| ---------------------------------- | ------ | --------- | ---------------------------- |
| all three (shipped)                | 1,921  | 79        | no                           |
| drop the character-count condition | 2,278  | 112       | yes                          |
| drop the function-word condition   | 2,210  | 119       | no                           |
| drop the island condition          | 2,355  | 84        | no                           |
| the function-word condition alone  | 2,759  | 119       | yes                          |

The character-count condition is the one that saves the spacing this decision
exists to protect: drop it and `separate 削除 right`, `履歴 view (fold …)` and
`掲載終了 flag, candidate name` all close, and every one of those spaces is
English. The other two are conservative margins, and their independent
necessity is NOT demonstrated by any example here — the island condition
declines 434 further boundaries, and the five it declines in `prd/` read as
correct conversions (a Japanese run with a code span on one flank and an
ordinary token such as `ADR-0087` on the other). They are
kept because the two costs are not symmetric: a margin costs an unconverted
boundary, which goes into the declared residue below, while being wrong costs
somebody's English sentence.

The accounting below is one instrument's, over the claimed scope with
`docs/db/` excluded — that directory is tbls-generated, so an edit there is
reverted by the next regeneration, and its 42 boundaries sit outside the
conversion's reach rather than inside its residue. Before the pass: 4,204
candidate boundaries in 121 files. The pass removed 1,921 spaces. After it:
2,291 boundaries remain in 113 files. Those two totals differ by 1,913 rather
than by 1,921 because the after-count includes prose this change itself writes:
this record contributes five spaced boundaries and the rewritten convention
bullet three more, all of them English-matrix and all of them correct as they
stand. Per converted file the drop equals the conversions exactly; closing a
space created no new boundary anywhere.

The remainder is not one thing:

| residue                                              | count | why it stayed                                 |
| ---------------------------------------------------- | ----- | --------------------------------------------- |
| English matrix                                       | 889   | correct as it stands — English word spacing   |
| Japanese matrix, not confidently so at this boundary | 847   | the conservative side of the three conditions |
| classifier undecided                                 | 412   | needs a human reading, one boundary at a time |
| heading enumeration (`## 5.3 タイトル`)              | 138   | structural, not orthographic — see below      |
| escaped backtick on the line                         | 5     | code-span pairing no regex mask gets right    |

Those rows are classes of the CONVERSION's decision, not a census of matrix
language, and the difference matters to whoever picks this up. Classified
instead by the character-ratio reading used earlier in this record, 1,394 of
the 2,291 (61%) are English matrix and correct exactly as they stand. The same
reading counted 1,386 before the pass, and the eight-boundary difference is
this change's own new prose — so the conversion closed no English-matrix
boundary at all, which is the property it was built to guarantee. The two
classifiers disagree by about five hundred, which is the same undecidability
this record rests on: the work genuinely left for a person is bounded between
roughly 900 and 1,264, not known exactly.

The heading class is a decision, not a gap: the corpus writes the space between
a heading's enumeration token and its title far more often than it closes it —
by a ratio that runs from about 5 : 1 up to two orders of magnitude depending
on how narrowly the enumeration token is defined, and spaced under every
definition tried — so that space is structure and the orthographic rule does
not reach it.

**Reopening condition.** Machine enforcement is reopened by an instrument that
decides matrix language rather than character classes — not by a better mask,
which is the part already bought. The 1,264 boundaries left conservative,
undecided or declined are reopened by a person reading them — an upper bound,
since the paragraph above puts the genuinely-left work nearer 900. That reading
is work this pass did not do: `prd/` was read in full, and the rest were
decided by the three conditions, so the per-boundary cost of the remainder is
higher than the per-boundary cost of the 1,921.

## Alternatives considered

- **Make the space canonical instead.** Rejected. It contradicts
  `docs/design/README.md` §11 head-on, and it is the minority at every root
  measured — by boundary count roughly 1 : 13 in `docs/`, 1 : 7 in `prd/`,
  1 : 1.5 in `specs/` root, 1 : 2.8 in `specs/archive/` — so it also carries
  the larger conversion debt of the two.
- **Declare `specs/` out of scope and leave the split standing.** Rejected on
  the measurement: `docs/` and `prd/` are split too, so the split is not a
  property of `specs/`. Writing the exemption closes the filed question and
  leaves the same question inside the convention's existing scope.
- **Decide nothing and record nothing.** Rejected: with no record the
  re-derivation is free and endless, which is the loop the question was filed
  to stop.
- **Add a `pnpm check` lane that enforces the rule.** Rejected on the
  measurement above. Precision is not buyable by a better parser here, because
  the residue is not a parsing failure — it is a semantic question about the
  sentence, one level above the character classes any such sweep reads. The
  measurements above are the direct evidence: the quantity a lane would have to
  get right varies seven-fold between the directories it governs, moves by
  seven points on a defensible choice of counting unit, and is wrong in both
  directions — so any lane ships one guess as a verdict: a check whose green
  would be read as coverage of a class it is constitutionally unable to judge.
- **State the rule without the matrix-language condition.** Rejected. Short is
  not worth wrong: the unconditioned rule instructs a writer to close about
  1,400 spaces inside the claimed scope that must stay open, most of `prd/`'s
  among them.
- **Leave the existing prose alone and bind only new writing.** Rejected: a
  canon whose own corpus contradicts it teaches the contradiction, and the
  split is what the question was filed about. What is genuinely impossible is
  the replace-all, not the conversion.
- **Convert with a replace-all over the whole scope.** Rejected on the
  measurement: a third of the in-scope boundaries are English word spacing, so
  a sweep is wrong about a third of what it touches, concentrated in `prd/`
  where it would be wrong four times in five.
- **Convert `specs/archive/` too, for uniformity.** Rejected: the archive
  exemption is the same scope declaration the rest of this record rests on, and
  145,161 boundaries of frozen history is exactly the case it exists for.
- **Edit the archived spec's declaration to agree.** Rejected: `specs/archive/`
  is frozen history, and the repository's most-repeated scope declaration is
  that later decisions do not rewrite it. The canon states its precedence
  instead, which reaches every such declaration rather than the one that
  happened to be noticed.

## Consequences

- New prose in the three claimed roots has one answer to a question that
  previously had two, and the convention bullet carries the answer where a
  writer already looks for the 分 rule.
- Just under half the in-scope boundaries are converted (1,921 of 4,204) and
  the rest is enumerated rather than forgotten. Nothing makes a residual
  boundary red, because nothing reads it. The residue table SIZES the
  remainder; it does not LOCATE it, and no detector ships, so a later pass
  re-derives the positions from the boundary definition and the three
  conditions above — both of which are stated here for exactly that purpose.
- Compliance is unmeasured by construction. That is the accepted price of the
  matrix-language condition: a rule that reaches every writer and no lane,
  rather than a lane that reaches one spelling and is read as reaching the
  class.
- The condition costs a reader one extra clause and is load-bearing: this
  record is itself an instance of it, since every Japanese term quoted above
  sits inside an English sentence and keeps its spaces.
- `docs/design/README.md` §11 keeps its own jurisdiction over UI copy, and
  states the tight rule there WITHOUT the matrix condition. That is not a
  conflict — UI copy in the label modules is Japanese-matrix by construction,
  so the condition would never fire — but the two are not the same sentence,
  and the convention points at §11 as the prior statement rather than claiming
  identity or restating the rule twice.
