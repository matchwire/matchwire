# 0176 — Candidate education is two-layered — studyType stays the raw verbatim wording and a structured level rides the shared ordered ladder

Status: Accepted (2026-08-15, revised 2026-12-28)

## Context

Education spans both sides of the match asymmetrically: the job side states a
minimum on an ordered education ladder (`none < high_school < associate <
bachelor < master < doctorate`), while the candidate side's
`studyType` is free text mirroring JSON Resume — and the editor's curated
select saves the current locale's display string verbatim. The two sides
therefore could not be compared mechanically — the same "one side coded, one
side free text" asymmetry ADR-0174 closed for languages.

Languages resolved it by closing the vocabulary outright, because a language
name has a standard closed vocabulary. Education degree wording does not:
"MBA", a degree with a major, an accelerated or unfinished program are all
legitimate values no six-rung ladder can own. ADR-0174's own criterion —
raw-verbatim preservation is for open vocabularies — lands education on the
opposite side of the line from languages.

## Decision

- **One ladder for both sides; the candidate holds it without `"none"`.**
  The candidate-side level vocabulary is the job-side education ladder minus
  `"none"` — a disclosed not-required is a statement about a requirement,
  never an attribute a person holds. The suffix relationship is pinned by
  test so the two sides cannot drift.
- **The axis is education level — never certification or licensure.**
  Professional certificates stay on the certifications axis.
  The education ladder excludes them.
- **Two layers, the skills precedent: raw verbatim `studyType` plus a
  structured optional `level`.** `studyType` is an open vocabulary and keeps
  the exact wording in every path (editor, import, extraction, migration);
  the coded rung rides a separate optional field. The language-style
  enum-only closure was rejected for this axis by ADR-0174's own criterion.
- **A mappable `studyType` always owns `level`.** The write choke derives
  the level from the wording whenever the curated mapping table resolves it,
  overwriting a stale value — clients that rewrite `studyType` without
  sending `level` can never strand the pair. Only an unmappable or absent
  `studyType` lets an explicit level (CV extraction, an MCP client) stand.
  The mapping table starts from the editor's curated wordings plus a minimal
  set of unambiguous aliases — and each ladder code resolves to itself, so an
  already-coded wording echoes — and grows one observed value at a time; an
  unmapped wording is a legitimate value that keeps only its raw text, never
  an error.
- **No code compares the two sides today.** The shared ladder makes a
  mechanical comparison possible. If one is built, it compares positions on
  the ladder and asks no model. A job-side `"none"` floor is then satisfied by
  construction, and a candidate with no structured level compares as unknown,
  not as a failure (undisclosed education must not silently reject).

## Alternatives considered

- **Close `studyType` onto the ladder (the language-style enum)** — rejected:
  the wording is an open vocabulary, and collapsing it destroys legitimate
  values ("MBA", named programs) plus the JSON Resume standard body's
  readability.
- **Independent rungs for KOSEN / vocational school** — rejected: the ladder
  cannot order them against each other, the same reason professional
  certificates are not rungs; `associate` absorbs them.
- **The editor sends `level` explicitly** — rejected: deriving at the single
  write choke keeps every client (UI, MCP, import) on one healing path with
  zero UI delta and no cross-path drift.
- **Explicit `level` outranks the mapping (derive only when absent)** —
  rejected: a client that edits `studyType` without resending `level` would
  strand a stale rung; ownership by the mappable wording is the
  self-consistency rule.

## Consequences

- Both sides carry a level on one shared ladder, so a later comparison needs no
  new data; wording fidelity is preserved everywhere.
- The mapping table is a governed allowlist: coverage grows deliberately,
  and unmapped wordings stay raw-text-only rather than guessing. The table
  gives them no level, and a level that such an entry already carries stays.
- Two layers can disagree only where the wording is unmappable; conflict
  review surfaces a re-import that disagrees on the rung.
