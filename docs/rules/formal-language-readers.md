# Code that reads a formal language

- Read a formal language with that language's own parser, never with line
  regexes: a line regex cannot read every legal spelling, and each spelling
  that it cannot read is a document the check stops judging. The ICU,
  Markdown, HTML and YAML parsers are in the root `devDependencies`
  (ADR-0190).
- Let the parser refuse text that is not the language. An instrument may also
  refuse a document whose shape it cannot map, but only through an explicit
  ledger with a test per entry, never through a spelling check (ADR-0190).
- Instruments that share a reader share its refusals: a spelling that one
  instrument's ledger refuses is refused by all of them, so that two checks
  never disagree about one document (ADR-0197).
- A language that embeds another enters the shared reader through a pre-view
  written in the embedding grammar, with offsets kept, so that a finding
  points at the real position (ADR-0206).
