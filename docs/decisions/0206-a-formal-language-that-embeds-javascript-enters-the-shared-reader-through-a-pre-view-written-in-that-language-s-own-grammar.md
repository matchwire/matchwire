# 0206 — A formal language that embeds JavaScript enters the shared reader through a pre-view written in that language's own grammar

Status: Accepted (2026-08-31); amended 2026-09-05 — the workflow-contract test suites retired (ADR-0220).
The shared reader and its MDX pre-view stay; its instruments are the `scripts/check-*.mjs` guards and `ee-vocabulary-guard.mjs` that import it

## Context

ADR-0190 said a formal language this repo reads mechanically is read by ITS OWN
PARSER. ADR-0197 said instruments sharing an interpretation layer reconcile
their refusal ledgers by union. Between them they leave one question open, and
`.mdx` is where it surfaced.

`scripts/js-source-view.mjs` reads source as JavaScript. Its first gate is the
extension: a path whose suffix names no `ts.ScriptKind` is refused, because the
language has to be chosen before the text can be read. `.mdx` names none, so
the shared reader refused all 36 tracked MDX files. `scripts/workflow-jobs.test.mjs`
needed those files — MDX carries ESM imports — so it kept a PRIVATE parse and
read them as `ScriptKind.JS` anyway. That is exactly the drift ADR-0197 exists
to close: one instrument refusing a spelling the other reads.

The two instruments already shared the code that enumerates specifiers.
Each still parsed the input independently. Closing it looked like a choice
between two moves, and the measurement on `2d95e771b` disqualified both.

**Declare `.mdx` to be JavaScript** — add it to the ScriptKind table. Measured:
this changes nothing, because `parseSource` has a SECOND gate. Read as
`ScriptKind.JS`, 36 of 36 tracked `.mdx` files carry syntax errors, between 49
and 1,111 of them per file. They would fail the diagnostics gate exactly as they
failed the extension gate, and the only way to make the move work is to disable
diagnostics for one extension — deleting a refusal, which is the fail-open the
union exists to prevent.

**Refuse `.mdx` and report the 36 as unreadable** — honest and cheap, and it
costs nothing measurable today, because those 36 contribute ZERO importers. But
what it gives up is a CAPABILITY, and the day an `.mdx` acquires an import that
loss hides inside a constant-size ledger: a file already listed as unreadable
gaining an import is a change no identity pin can see.

The reading the private parse was buying turned out not to be worth defending
either. All 36 files parse only through error recovery, and repo-wide they
yielded exactly TWO specifier rows — both in
`apps/docs/content/docs/en/self-hosting.mdx`, both the prose
`import structuring, text rewriting` misparsed into an import declaration, and
neither resolving to anything.

## Decision

A formal language that EMBEDS JavaScript enters the shared reader through a
**pre-view written in that language's own grammar**, rather than by being
declared to be JavaScript or by being refused outright.

The pre-view locates the embedded JavaScript with the embedding language's real
parser, keeps those spans verbatim, and replaces every other character with
whitespace — the same length, the same line terminators, the same line count as
the input. What reaches the shared parser is therefore real JavaScript, so no
gate is loosened and no diagnostic is suppressed; and because offsets survive,
every line number an instrument reports still names a line the original file
has.

The embedding grammar's own refusal is a row on the shared refusal ledger, not a
swallow. `micromark-extension-mdxjs` validates each ESM chunk with acorn before
returning it, so an unterminated `import`, an `import` or `export` carrying a
syntax error, a JSX tag with no `>`, an unclosed attribute expression, and a
flow or text expression with no closing brace all raise — and each becomes a
refusal the sharing instruments report rather than a file that quietly leaves
the walk.

For `.mdx` this is `micromark` plus `micromark-extension-mdxjs`, both already
devDependencies, keeping the `mdxjsEsm` tokens. Measured on `2d95e771b` over the
36: readable by MDX's grammar 36/36, TypeScript diagnostics 0, offsets and lines
preserved 36/36. An import planted where MDX convention puts one is reached in
36/36, unchanged; one planted at the END, after prose, goes from 25/36 to 36/36.
False positives on the unaltered 36: 0, and the two misparsed prose rows are
gone.

The scan RANGE stays a per-instrument domain judgement, as ADR-0197 requires:
readable is not the same as swept, and `scripts/body-parser-limits.test.mjs`
declines `.mdx` explicitly rather than inheriting it.

## Alternatives considered

- **Add `.mdx` to the ScriptKind table.** Rejected on measurement: the same 36
  files fail the diagnostics gate, so reach does not move. Making it work
  requires disabling diagnostics for one extension, which is deleting an
  ADR-0190 refusal.
- **Refuse `.mdx` and carry the 36 in a ledger.** Rejected: it costs nothing
  today and gives up the capability permanently, and a file already on the
  ledger acquiring an import is invisible to an identity pin.
- **Depend on `@mdx-js/mdx` and compile MDX fully.** Rejected: heavy, and only
  the POSITION of the ESM is wanted. The tokenizer already in the tree answers
  exactly that.
- **Split the file into blank-line-delimited blocks and parse each.** Tried in
  `workflow-jobs.test.mjs` and reverted. It is a second grammar written in
  passing: it cut multi-line imports containing a blank line — which MDX's real
  grammar does NOT cut, since acorn decides where the statement ends — and its
  separator never matched CRLF at all.
- **Concatenate the ESM chunks and parse the concatenation.** Rejected: it
  breaks the offset contract the two views already hold, so every line number
  reported against an MDX file would name the wrong line.

## Consequences

- `.mdx` joins `READABLE_EXTENSIONS`. The lane that derived its scan set from
  that list is gone — `comment-path-claims.test.mjs` is retired (ADR-0220) —
  and the list's reader today is the reader's own suite,
  `scripts/js-source-view.test.mjs`, which walks every tracked file under the
  ScriptKind its extension names and pins `.mdx`'s, the one kind no walk
  reads. No tracked `.mdx` carries ESM today, so nothing an
  instrument sharing the reader asserts moves — the first one to carry it is
  read on the day it merges.
- The refusal ledger grows to a fourth row. The ledger is pinned by identity
  once, in `scripts/js-source-view.test.mjs`; a lane that shares the reader
  witnesses every row through its own entry point — and a
  witness another row can absorb is not a witness. Two shapes escape the
  absorption: text the embedding grammar refuses and JavaScript ACCEPTS, or an
  assertion pinned on the row's own words rather than on the refusal's mere
  existence. A witness with neither is caught by the syntax-error row, and the
  new row is never exercised. Which lanes witness the ledger is a
  separate question from which lanes import the reader, and the gap between the
  two sets is measured rather than assumed.
- No instrument sharing this reader keeps a parser of its own any more, and a
  file the shared view refuses is REPORTED rather than dropped from a walk. That
  list is empty on `2d95e771b`, so the anti-vacuity for it is planted fixtures
  for each ledger row rather than a count of the tree.
- The union is proven by mutation: disabling any one row turns every lane that
  witnesses the ledger red — four of them on the tree this was decided on. The gap
  the bullet above names was one lane, `comment-path-claims.test.mjs`, which
  imported the reader, witnessed no ledger row and stayed green under every
  mutation; that lane is retired (ADR-0220), and the gap is measured again
  against today's importers. Four instruments share the reader —
  `check-string-limits.mjs`, `check-absence-claims.mjs`,
  `check-space-y-children.mjs` and `ee-vocabulary-guard.mjs` — and each one's
  suite witnesses every row of `UNREADABLE_SHAPES` its walk can reach (every
  row for the first three; rows 1 and 2 for `ee-vocabulary-guard.mjs`, whose
  walk reads no `.mdx` and hands the reader no parser), whose identity pin is
  the reader's own suite's. `edition-boot-points.test.mjs`
  imports `parseSource` as the parser for a census of its own and witnesses no row:
  it is the one importer outside the table, a test rather than an instrument,
  and it is named here rather than absorbed.
- MDX syntax OTHER than `mdxjsEsm` is not followed. Expression blocks and JSX
  attributes can carry JavaScript too, but the only specifier position they
  admit is a dynamic `import()`, and the tree holds zero `mdxFlowExpression` and
  one JSX flow tag with no expression in it. Named as residue, not chased.
- An unclosed JSX ELEMENT (`<Foo>` with no closing tag) is an AST-level
  complaint, not a tokenizer one, so it reads clean. One character from the tag
  shape that does refuse, and recorded for that reason.
- Frontmatter is read as body. `micromark-extension-frontmatter` is not
  installed; all 36 files carry frontmatter and reading it as body yields zero
  diagnostics and zero false positives.
