# 0237 — An occupation is one number and one embedding — ESCO is the default dictionary, a typed word is an occupation at once, tidying is nightly maintenance and happens once, merging is the person's pick, and human approval is retired

Status: Accepted (2026-09-19). Supersedes the "only human-reviewed vocabulary
versions are canonical" posture in the non-goals of the earlier plan for
growing the occupation vocabulary. It amends ADR-0155 (occupations leave its scope) and ADR-0023 (one sentence, see
Consequences); ADR-0102 is unchanged.

## Context

The 2026-07 design (the occupation model items 3–4) numbered only the ~3,000 ESCO
occupations shipped with the product. Any other word a person typed was kept
as a raw string outside job counts, facets and reports, and the vocabulary
grew only through a growth queue (`occupation_term_suggestions`) plus a
maintainer command (`review-occupation-suggestions`) that promoted terms into
a per-language alias table by hand. No runbook or trigger ever ran that
workflow; the queue held zero rows when this was measured. Search
matched characters against aliases, so a word in one language never found the
occupation named in another.

On 2026-09-16 the maintainer chose ESCO as a default vocabulary. People
can register words outside it. A word counts and becomes usable immediately.
The system handles the clerical work. Only the person can decide whether
two words name the same occupation. They do so by picking from ranked
suggestions. Search
uses meaning across ja / en / zh-Hans / zh-Hant. Two further rulings on
2026-09-19 clarified when to normalize a term. A tidied row is never re-tidied ("Once normalized, a term should
stay stable. It can change only once"), and an untidied word stays out of other
people's suggestions until the nightly tidy has run ("Normalization resolves duplicates
so suggestions should wait until then").

## Decision

1. **One table, one row per occupation.** A row carries a number, four
   display names (en / ja / zh-Hans / zh-Hant), one embedding, the embedder
   that produced it, and a durable "tidied" mark. ESCO's 3,039 occupations are
   seeded in that same shape as the default dictionary, already tidied. ESCO's
   ~30,000 English alternate labels and its descriptions are embedding
   material folded into the row's document; they are never rows of their own.
   A row's ESCO URI, when it has one, stays recoverable on the row.
2. **Search is by meaning.** The typed text is embedded and the nearest
   occupations are returned across languages; a display-name exact match is
   pinned first (a reorder, not a second search). There is no text-match
   search and no per-language alias table. Only tidied rows that the tidy
   judged to be occupations are candidates.
3. **"Add as typed" creates a row at once** and returns its number without
   calling an LLM; the word counts from that moment and the person who added
   it keeps their own chip. The row enters other people's suggestions only
   after the nightly tidy has completed on it.
4. **Tidying and translation are nightly maintenance** (ADR-0198 class,
   ADR-0199 budget): spelling normalized to ESCO's conventions, four names and
   a description written, the embedding rebuilt. A row is tidied at most once;
   once the mark is set no automation rewrites its names or description, and
   no job clears the mark. Failures wait a day. The batch reads only the
   occupation names people registered, never a posting's prose.
5. **Merging is the person's act of picking a search result.** A background
   merge folds only near-identical user-added rows into the older one and
   repoints the references; ESCO rows are never merged away. A user-added row
   nobody references is deleted after a grace period.
6. **No human approval step exists anywhere.** The growth queue and the
   maintainer review command are retired.
7. **The embedder is recorded on the row.** Changing the embedder is a
   planned migration that rebuilds every row's embedding from the document
   material the row keeps (ADR-0024's posture), never a silent config flip.

## Alternatives considered

- Keep the growth queue and maintainer approval — the maintainer rejected it
  ("People should not have to do such routine work").
- Ask an LLM "is this the same occupation?" while the person waits — rejected
  in the ruling; instant ranked candidates are worth more than a verdict, and
  the person decides.
- Per-language alias tables with text matching — unnecessary once search is
  by meaning; aliases become embedding material.
- Tidy "on reaction" (a job per addition, minutes later) instead of nightly —
  about three times the LLM cost and daytime budget contention for a change
  nobody is waiting on (audit ④'s measurement; decision (c) on 2026-09-19).
- Let the tidy revise a row again on later nights — rejected by the
  maintainer: a display name that keeps changing is worse than one imperfect
  first pass, and repeated LLM passes are non-deterministic.
- Show an untidied word to other people immediately — rejected by the
  maintainer: the word is normalized and merged only when tidied, so before
  that it must not be suggested at all.
- One embedding per language per occupation from the start — the ruling
  keeps one embedding per occupation; the accuracy measurement that would have
  opened the four-embedding variant was cancelled ("No measurement needed", answer to question 6).

## Consequences

- ADR-0102's license decisions are unchanged; the "human-reviewed versions
  only" reading once attributed to it is retired here.
- ADR-0155's scope no longer includes occupations (decision (b) on 2026-09-19:
  the harvested-term mechanism is not widened, and occupations leave it).
- ADR-0023's rule stands: the tidy batch never reads a posting's prose.
- ADR-0072 / ADR-0104 are unchanged: occupation numbers stay predicate-only in
  ranking.
- A typo survives only when the correct occupation was pinned first and the
  person still added the typed word; it disappears once everyone removes the
  chip.
- Costs (audits ① and ④, 2026-09): embedding about $0.00002 per row and
  about $0.06 for the whole ESCO seed — derived from the measured token
  count of the seed documents at the list price, not a billed figure;
  tidying about $0.57 per 1,000 rows, extrapolated from the tokens one
  20-row batch measured.
- The table redesign, the search choke, the immediate registration, the
  nightly tidy, the sweep and the retirements each merge as their own unit in
  the order the consolidation table fixed; this record is the why
  they share.
