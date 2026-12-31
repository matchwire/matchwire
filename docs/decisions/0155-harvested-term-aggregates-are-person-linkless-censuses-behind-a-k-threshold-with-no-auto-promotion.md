# 0155 — Harvested term aggregates are person-linkless censuses behind a k-threshold with no auto-promotion

Status: Accepted (2026-08-06), amended 2026-09-25 — occupations leave this ADR's scope (ADR-0237); the `occupation_term_suggestions` example in Decision is retired with that queue and the person-linkless posture is now exemplified by `skill_terms` itself. Amended 2026-12-25: a write that removes a name counts it again, so counts no longer go stale.

## Context

Free-text profile fields (skills, company names — and later candidates such as
certifications or schools) splinter into spelling variants that break
normalized matching and grouping. Occupations are answered by one table with
one row per concept and semantic search over it (ADR-0237), but no such table
exists for every field, and building one per field is not worth it. The honest middle ground is to suggest
**what other candidates already wrote** — which immediately raises a privacy
question: a suggestion sourced from few people is close to showing someone
else's profile content.

## Decision

Fields without a curated master get a **harvested term aggregate**: a global
collector table (one per field, e.g. `skill_terms`, `company_terms`) with the
shape `normalized` (PK, the field's existing normalization fold — never a new
one) / `display` (first-observed verbatim spelling, never updated by a recount) /
`person_count`, governed by five rules:

- **No person link, by structure.** Rows carry no person, organization, token,
  or email column — the table stores the term and its census, never who wrote
  it. The write that removes a name knows the name, so it can recount it
  without such a link.
- **k-threshold before exposure.** A term becomes a suggestion for OTHERS only
  at `person_count >= TERM_SUGGESTION_MIN_PERSON_COUNT` (= 3). Below it, the
  aggregate knows the term but never shows it. Count-bearing APIs return no
  counts — ordering-only use, no new exposure surface for aggregate values.
- **`person_count` is a census, not a counter.** Every write that changes a
  stored profile recounts the names it added and the names it removed, in its
  own transaction: a save of some sections, a save of the whole document, the
  erasure of a person, and the close of the candidate side of a person who
  keeps a staff seat. Each count is a containment probe over the field's
  expression index. A name that nobody states has no row, and a removal never
  creates one. So a name leaves the suggestions as soon as fewer than three
  people state it, and nobody has to run a repair.
- **One lock, taken last.** A recount takes one advisory lock for the three
  tables, after the profile has changed and before it counts. Of two
  transactions that remove the same name, the later one therefore counts after
  the earlier one committed. The lock is the last one its transaction takes, so
  its holder waits for no other writer, and an erasure that waits for object
  storage does not hold it. A save that changes none of these names does not
  take it.
- **No auto-promotion.** The aggregate never feeds a curated vocabulary.

## Alternatives considered

- **Per-keystroke `SELECT DISTINCT` over the source column.** No table to keep
  fresh, but a full scan per keystroke, and normalized values are unusable for
  display (whitespace/kana folds destroy the spelling) — a display
  representative must be stored somewhere anyway.
- **Suggest below the threshold (k = 1).** Suggestions appear from the first
  user, but a lone person's vocabulary becomes visible to strangers —
  effectively leaking profile content through the suggestion box.
- **Store contributor links for exact count maintenance.** Erasure-accurate
  counts, but the table would become person data (erasure classification,
  disclosure surface, retention questions) for a number whose only use is
  ordering and a visibility gate. Counting at each write gives the same
  accuracy without them.
- **Count only additions, and repair the rest later.** This was the rule until
  2026-12-25, with a command that recounted everything. Nothing ran the
  command, so a name stayed visible after the people who stated it were gone,
  which is what the threshold exists to prevent. A nightly recount would leave
  the same gap for up to a day.
- **Subtract one on removal.** Cheaper than a count, but one missed write stays
  wrong for good. A count also corrects an earlier error in the same name.
- **A database trigger on `persons`.** It would cover every writer, but the
  rule would stand in a second place beside the registered write owners, and it
  would run for every bulk update.
- **A curated master per field (ESCO skills import, corporate registry API).**
  Highest quality, but each is its own project with licensing and coverage
  questions; the aggregate works for any free-text field from day one and
  does not block a later master (the combobox consumer stays the same).

## Consequences

- Any free-text field gains a suggestion source with one table, one entry in
  the recount, and one search choke — no per-field privacy re-litigation.
- A new write that changes a stored profile must call the recount, or the counts
  of the names it changes go wrong.
- Migration 0274 corrects the counts from before the 2026-12-25 amendment, once.
  It ships in a later release than the recount: the earlier release keeps
  serving for some minutes after a migration, and its writes must already count
  removals. After a rollback to a release without the recount, a name whose
  count goes wrong stays wrong until a write next adds or removes it.
- No command recounts a whole table. A count that needs repair means that a
  write misses the recount, and that write is what to fix.
- Writes that change these names wait for each other while one of them counts.
- Creating a person does not recount. The product creates people without a
  skill, a company or a certificate.
- The aggregate tables register like every global collector: choke-write
  owners, `no_person_data` erasure posture, `GLOBAL_COLLECTOR_TABLES`
  membership — the structural privacy claim stays test-enforced.
- Suggestions can lag reality (a term used by many shows only after its
  third distinct person saves) — accepted as the price of the threshold.
