# Wikidata occupation labels (vendored data)

- **Files**: `occupations.json` (snapshot), `ja-diff-report.md` /
  `zh-hans-diff-report.md` / `zh-hant-diff-report.md` (generated review
  tables)
- **Source**: Wikidata, via the Wikidata Query Service (WDQS,
  <https://query.wikidata.org/sparql>) — every item holding an ESCO
  Occupation ID (P4652), with its ja label (`rdfs:label`), ja aliases
  (`skos:altLabel`), and every zh-tagged label/alias.
- **Fetched**: 2026-07-25 (the snapshot's `fetchedAt` field is authoritative;
  the exact SPARQL query is recorded in its `query` field).
- **License**: [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)
  — Wikidata's structured data carries no attribution obligation; the source
  is recorded here for provenance.
- **Provenance**: fetched by
  `pnpm --filter @matchwire/db fetch-occupations-wikidata` in one SPARQL
  query. `escoId` is the P4652 value (the ESCO occupation URI's UUID,
  lowercased); items are sorted by `(escoId, wikidataId)` for stable diffs.
  Labels/aliases are merged into the sibling `../occupations-<locale>.json`
  files as synonyms by `merge-occupations-wikidata` (never auto-promoted to
  `preferred` — the normalization mismatches land in the per-locale diff
  reports for human review).
- **zh canonical mapping** (`canonicalZhLocale` in
  `src/scripts/occupation-data.ts`, applied at fetch/parse time — the
  snapshot only carries the two resolved sides):
  - `zh-hans` / `zh-cn` / `zh-sg` / `zh-my` → `zh-Hans`
  - `zh-hant` / `zh-tw` / `zh-hk` / `zh-mo` → `zh-Hant`
  - bare `zh` and any other tag → excluded (no script guessing — the i18n
    glossary forbids settling a side by machine script detection/conversion)
  - one label per side, picked in the priority order above; losing labels and
    all zh aliases fold into that side's alias list. Sides never mix.
- **Usage scope**: read by `merge-occupations-wikidata` (and the DB-free data
  tests). Never fetched at runtime.

Update procedure: re-run
`pnpm --filter @matchwire/db fetch-occupations-wikidata`, review the snapshot
diff, then `pnpm --filter @matchwire/db merge-occupations-wikidata` to fold
new labels into the `../occupations-<locale>.json` files and regenerate the
diff reports, and re-run `pnpm --filter @matchwire/db import-occupations`.
