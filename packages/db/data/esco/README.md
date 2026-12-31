# ESCO occupations (vendored data)

- **File**: `occupations_en.csv`
- **Source**: ESCO (European Skills, Competences, Qualifications and
  Occupations), European Commission — <https://esco.ec.europa.eu>
- **Version**: ESCO v1.2.1 (3,039 occupations)
- **License**: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) —
  attribution lives in `../../README.md` §ESCO attribution.
- **Provenance**: assembled from the public ESCO API
  (`https://ec.europa.eu/esco/api`, `selectedVersion=v1.2.1`) by walking the
  occupations concept scheme (the portal download requires an interactive
  form). Columns are the subset of the official classification CSV the
  importer consumes — `conceptUri,iscoGroup,preferredLabel,altLabels,hiddenLabels`
  — plus a sixth, `description`, that the API supplies and the portal CSV does
  not (see below). `altLabels`/`hiddenLabels` are newline-separated inside
  the quoted cell (the official convention). `iscoGroup` is derived from the
  ESCO occupation code's leading digits; `generate-occupations` selects rows by
  it, and the import does not store it. The API does not expose
  `hiddenLabel` for occupations, so that column is empty in this assembly.
- **`description`**: ESCO's English description of the occupation,
  `description.en.literal` of
  `GET /resource/occupation?uri=<conceptUri>&language=en&selectedVersion=v1.2.1`,
  appended by `pnpm --filter @matchwire/db fetch-esco-descriptions` (8
  parallel requests by default, 30 s timeout, a non-200 or transport error
  retried up to 3 attempts per URI; the file is written only when every
  occupation has a non-empty description — one empty answer refuses the
  whole run). The description is embedding material: the row's document
  opens with the English name and this text, so the importer requires the
  column and refuses the five-column file by name. Measured run of
  2026-09-19: 3,039 / 3,039 descriptions in 453 s at 12 (`--concurrency 12`)
  parallel, 0 retries, 0 empty; +913,972 bytes to the file (p50 276, max 1,127 characters per description).
- **Usage scope**: read by `import-occupations` (and the DB-free data tests,
  which pin the six-column header, the 3,039 rows and a description on every
  row). Never fetched at runtime.

Update procedure: re-assemble (or portal-download) the newer version's
occupations EN CSV with the five label columns, replace the file, run
`pnpm --filter @matchwire/db fetch-esco-descriptions` to append the
descriptions (it accepts the five-column file and rewrites it in place; a
six-column file is accepted too and every description is refetched), bump
the version here, in `ESCO_API_VERSION` (`src/scripts/fetch-esco-descriptions.ts`)
and in the importer's `source` tag, then re-run
`pnpm --filter @matchwire/db import-occupations` and the seed embedding step
it prints.
