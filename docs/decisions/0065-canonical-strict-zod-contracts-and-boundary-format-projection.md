# 0065 — Canonical strict Zod contracts and boundary format projection

Status: Accepted (2026-07-02, revised 2026-12-31)

## Context

Originally, `packages/schema` contained unversioned TypeScript interfaces
that treated the open standards themselves — JSON Resume on the candidate
side, schema.org JobPosting on the company side — as _the_ contract, and
`packages/db` coupled `jsonb` storage to them via `$type<>()`. The research
deep-dives on interoperability and skill taxonomies found this backwards for matchwire's core:
the JP condition fields (desired annual pay · current annual pay · job search intent · languages CEFR/JLPT · preferences
work location) do not exist in those standards, so a standards-first contract would
exile the _substance of the conditions_ into extension ghettos, while the
standards' deliberate looseness (JSON Resume: `additionalProperties: true`,
zero required fields) gives an AI-written pipeline no validation floor at
all. ADR-0064 had also explicitly delegated the profile `jsonb`
shape, the `claim_path` grammar, and the capture enum gates here. This ADR
records the one-way doors: names and formats that, once written into stored
documents and external exports, can only be changed by migrating every row.

## Decision

1. **Canonical = matchwire's own strict, versioned Zod contract; standards
   are boundary formats behind projectors.** `CandidateProfile` and
   `JobPosting` in `@matchwire/schema` are `z.strictObject` at every nesting
   level (unknown keys rejected anywhere), every field `.describe()`d, with
   the JP condition fields as first-class fields on structured scales
   only (ISO 4217 / ISO 3166-2 / CEFR / JLPT — no free text). Everything
   that crosses a boundary — DB writes, queue payloads, imports, future MCP
   inputs — parses against the canonical schema; standards are I/O
   projections (JSON Resume now via `fromJsonResume`/`toJsonResume`
   [documented-lossy import]; a job posting's schema.org JSON-LD now, export
   only, via `toSchemaOrgJobPosting`; a profile's schema.org projection and VC
   are named future projectors added per public surface). The person's own export adds
   each occupation reference's display name in the person's saved language
   (the reading rule of ADR-0237), and the round-trip is defined on the
   STORED document: the export, imported and passed through the save choke's
   occupation strip (`withOccupationNumbersOnly`), equals the stored
   document. Skills stay raw verbatim
   strings — one skill per element, never split or normalized away.
2. **One extension namespace, locked names.** On export, matchwire data
   never becomes scattered `x_*` keys: it lives under the single
   `x_matchwire` key (top-level for the JP fields + `schemaVersion`;
   per-entry for `provenance`/`proficiency`), and a schema.org
   projection uses `additionalProperty` with `propertyID` URIs. The mapping
   table in `src/extension-namespace.ts` is the lock; tests assert it covers
   exactly the JP first-class fields.
3. **URI namespace locked to `https://matchwire.dev/schema/...`** — contract
   `$id`s are `<base>/<contract>/<major>` and property URIs
   `<base>/property/<name>` (gate decision 2026-07-02). These strings appear
   inside exported documents, which is what makes them irreversible.
   Publication location (maintainer ruling 2026-07-19): contract
   `$id`s for committed snapshots dereference at the docs site's
   `/schema/<contract>/<major>` route —
   `apps/docs` serves every committed snapshot byte-identical
   (`application/schema+json`, CORS `*`), with a drift gate
   (`apps/docs/scripts/schema-serving.test.mjs`) enumerating
   `packages/schema/contracts/` to pin `$id` ⇄ filename ⇄ served path; the
   `matchwire.dev` apex → docs service wiring (custom domain + DNS) lives in
   matchwire-infra. Property URIs stay identifiers only — they are not JSON
   Schema documents and are deliberately not served.

   A new major leaves the preceding snapshot frozen and available (point 5).
   Of the [sixteen contracts removed from core](../../packages/schema/README.md#read-an-old-document),
   fourteen ended outright and two moved to EE. None has a successor at the
   old URI. When a contract ends, the frozen snapshots of its earlier
   majors end with it. `candidacy` and `requisition` are the first ended
   contracts that had one. The last snapshot could misdescribe an older
   document because the schema could change within a major. Serving a
   replacement schema or an HTML page there would also give resolvers the
   wrong content. Those URIs therefore remain reserved and return HTTP 404.
   The producer's revision identifies the snapshot for a retired OSS contract.

4. **Proficiency scale id is the neutral `"mw7"`, never `"sfia7"`.** The
   7-level ladder is concept-aligned with SFIA's levels of responsibility,
   but SFIA licenses its wording — so the stored identifier and the level
   descriptions are matchwire's own, and SFIA stays a concept-level doc
   reference (gate decision 2026-07-02; the skills model §6/§8-3).
5. **SemVer `schemaVersion` with additive-only evolution.** Every canonical
   document embeds `schemaVersion`; each contract's major is locked (a
   per-major gate built by `schemaVersionForMajor`) and `parse` accepts any
   `<major>.x`. A minor bump may only add optional fields (Parallel Change).
   Committed JSON Schema snapshots (`packages/schema/contracts/*.schema.json`,
   generated by `z.toJSONSchema`, compared byte-for-byte in tests and
   excluded from formatters) make any silent shape drift a failing test.

   Revised 2026-07-26: the first major bump is real —
   open-thread-input and notification-event moved to major 2 (the
   organization-vocabulary wire rename). The recorded procedure: (a) the new
   major's Zod schema renames in place and renders a fresh
   `<contract>.v<new>.schema.json` snapshot; no parallel old-major Zod schema
   survives; (b) the old major's snapshot freezes byte-for-byte — its
   render-match test is replaced by a pinned-hash guard so it can never be
   regenerated — and stays served at its `$id` URI (URI irreversibility,
   point 3) until the whole contract ends; (c) a contract whose payloads are
   parsed in the same process that builds them, with no persisted document,
   queue payload, or external producer on the old major, cuts over WITHOUT an
   acceptance window or upcaster — the old-major key set is simply rejected. An upcaster chain
   remains unbuilt (YAGNI) until a bump has a persisted or external
   old-major carrier.

   Revised 2026-12-31: before the first public release (0.1.0), one frozen
   snapshot changed once. The description of `employmentTypes` in
   candidate-search-facets v1 named a private tracker key that no public
   reader can open, so the key left the sentence and the pinned hash moved
   with it. No keyword that validates a document changed. From that release
   on, a frozen snapshot changes for no reason, its descriptions included.

   Revised 2026-08-05: CandidateProfile v2 is the first major bump
   with both persisted and external old-major carriers. It follows the same
   snapshot procedure: candidate, anonymous, and dependent contract v1
   snapshots stay byte-for-byte hash-pinned and served, while the runtime
   canonical schemas move to v2 with no parallel v1 Zod schema. One
   idempotent DB migration rewrites every live `persons.resume` and historical
   `profile_versions.resume` inside the migration transaction, removes the
   retired `basics.email`, and sets `schemaVersion` to `2.0.0`; an ambiguous
   auth identity or normalized identity-email collision aborts the whole
   transaction. The canonical parse has no v1 acceptance window. JSON Resume
   is the one external old-major carrier that needs an upcaster: its lenient
   boundary mirror accepts an `x_matchwire.schemaVersion` in v1 or v2, maps a
   v1 document to the current v2 version, and discards `basics.email`; v1 is
   never admitted directly to the canonical contract.

   Revised 2026-08-06: before launch, CandidateProfile 2.1.0
   relaxes `basics.name` from required to optional so self-serve signup can
   create an honest not-yet-entered profile instead of inventing a name.
   Existing 2.0 documents remain valid and require no data migration; a new
   2.1.0 document without `basics.name` can be rejected by a consumer pinned
   to the earlier v2 snapshot. This producer-side incompatibility is a
   deliberate, bounded exception under the standing pre-launch posture
   (AGENTS.md): there is no supported external consumer or mixed-
   version acceptance window before launch, and a destructive reset is
   permitted if deployment state requires one. The contract version still
   bumps from 2.0.0 to 2.1.0 so the changed output capability is explicit.
   After launch, or once an external consumer is supported, this shape change
   requires a major bump and the frozen-snapshot procedure above; the
   additive-only rule otherwise stands.

   Revised 2026-09-05: the database schema review moved five contracts
   to major 2 under steps (a)–(c) above, with no acceptance window.
   Under decision D15, requisition v2 omits the v1 fields `openings` and
   `visibility`. D15 also narrowed candidacy's `origin` to `external` and
   employment's `endReason` to `resignation` | `termination`. Decision D10 dropped the
   rule-presence boolean from talent-pool-entry and restricted the
   talent-pool-member-entry `source` to `manual`. None has a persisted
   or external old-major carrier: the employment
   document is built and parsed in one process, and the other four are
   never produced outside it. The v1 snapshots of employment,
   talent-pool-entry and talent-pool-member-entry are hash-pinned and stay
   served at their `$id`. Those of requisition and candidacy ended with
   their contracts (point 3).

   Revised 2026-09-06: CandidateProfile 3.0.0 dropped the retired
   keys (`desiredSalary`, `languages[].cefr` / `jlpt`, the side-job values of
   `mobility`) under the same procedure (a)–(c); the dependent
   anonymous-candidate-profile and match-proposal contracts moved to major 3
   with it, and the readers' own contracts followed —
   talent-pool-member-entry v3 (the card carries `desiredSalaries` rows) and
   candidate-search-facets v2 (the currency-blind `desiredSalaryMin` / `Max`
   keys dropped). Every retired snapshot (candidate-profile v2,
   anonymous-candidate-profile v2, match-proposal v2, talent-pool-member-entry
   v2, candidate-search-facets v1) is hash-pinned in one frozen table keyed by
   file name and stays served at its `$id`. The persisted carrier is folded by
   one idempotent `persons`-only migration that applies exactly the retired
   readers' rules (the single range to one row: YEAR verbatim, MONTH ×12, HOUR
   and min-less yield no row; cefr/jlpt to the highest projected rung;
   side-job mobility onto `sideJobDesire` with `openToWork` derived off) and
   stamps `3.0.0`; `profile_versions` history is untouched because it is never
   parsed. JSON Resume stays the one external old-major carrier: its boundary
   mirror accepts v1, v2 and v3, upcasts an older document with the same
   rules, and only then runs the strict v3 parse. The strict parse itself has
   no old-major acceptance window — the review's earlier "no migration, the
   strict parse discards the keys" premise was false (strictObject rejects an
   unknown key), which is why the fold ships with the major.

   Revised 2026-09-12: JobPosting 2.0.0 narrowed the per-entry
   `occupations[].provenance` enum to `manual` alone — the job-occupation
   classification retired, so the reserved machine-inferred value had no
   writer — under the same procedure (a)–(c): job-posting v1 is hash-pinned
   and stays served at its `$id`, the dependent job-search-hit (v2) and
   match-proposal (v4) contracts moved with it, and the ten MCP tools that
   embed the posting took a per-tool major (`tools/<name>.v2.json`, the old
   file deleted — `packages/mcp/contracts/README.md`). The persisted carrier
   (`jobs.posting`) is folded by two idempotent migrations in one series: the
   value fold first (inferred elements out, an inferred-only set loses the
   key; the same migration also deletes the growth queue's `job_backfill`
   rows and narrows its CHECK), the `2.0.0` stamp second — split because the fold has to be true
   under the major that still spelled the value and the stamp only under the
   new one; `job_versions` history stays byte-identical (never the read
   model).

   Revised 2026-09-27: CompanyProfile 2.0.0 dropped the fact row's
   optional `source` — a company fact is its label and its value, and where a
   draft came from stays the import tray's attribute (design ledger D-156) —
   under the same procedure (a)–(c): company-profile v1 is hash-pinned in the
   frozen table and stays served at its `$id`; no dependent document contract
   embeds the fact row. The one persisted carrier (`organization_profiles`) is
   rewritten by one idempotent data-only migration that strips the key from
   every fact in order and stamps `2.0.0`; the two MCP tools that embed the
   document (`get_company_profile`, `save_company_profile`) keep their tool
   major under the pre-launch posture with the breaking change declared in the
   PR body (`packages/mcp/contracts/README.md`). The strict parse has no v1
   acceptance window; a caller sending `source` is refused at the boundary.

   Revised 2026-12-27: Employment 3.0.0 has neither `organizationId` nor
   `requisitionId`. The stored row takes its organization from the request,
   and the application of a hire names the opening. The change follows the
   same procedure (a)–(c): employment v2 is hash-pinned and stays served at
   its `$id` beside v1, and there is no acceptance window, because the
   document is still built and parsed in one process.

   The `unit` of a desired salary in CandidateProfile is always `YEAR`, and
   no code uses the value. It stays until the next major of CandidateProfile,
   and that major drops it.

## Alternatives considered

- **Extend JSON Resume (`x_matchwire`) as the canonical contract** — the
  original positioning ("the candidate side speaks JSON Resume"). Rejected:
  the condition fields would live entirely in extensions, and the
  standard's looseness provides no validation floor (the schema analysis reverses
  the old positioning).
- **Single Zod schema generating all surfaces** — rejected: structured-output
  / MCP JSON Schema is a lossy subset and JSON-LD is a different category;
  one Zod truth plus small per-surface projectors instead (the schema analysis).
- **New `packages/contracts` + `packages/mapper`** — deferred: today's
  consumer count doesn't justify the split; `packages/schema` already is the
  contract package.
- **Date-based contract versions (MCP-style)** — rejected: contracts are
  artifacts like MCP tool definitions, not a protocol; SemVer communicates
  additive vs breaking (the schema analysis).
- **Keeping `"sfia7"` as the scale id** — rejected: it is a stored value
  written into `jsonb` from day one, and SFIA's licensing makes the name and
  wording a legal dependency matchwire doesn't need.
- **Runtime ajv validation of imports against the vendored JSON Resume
  schema** — rejected: adds a runtime JSON-Schema-validator dependency for a
  deliberately lenient boundary; a loose Zod mirror validates imports and the
  vendored schema (pinned `@jsonresume/schema@1.2.1`) is a test-time oracle
  for exports.

## Consequences

- Every Stage1 writer validates against one contract instead of inventing
  shapes; `packages/db` types its `jsonb` and capture enum columns with types
  inferred from these schemas, so storage and gate cannot drift.
- Renaming anything in the `x_matchwire` table, the `matchwire.dev` URIs, or
  the `mw7` scale id after launch means migrating every stored document and
  every external consumer — treat additions as cheap, renames as majors.
- New optional fields are cheap (minor bump + snapshot regen via
  `vitest -u`); required fields, renames, or type tightening require a major
  bump following the recorded procedure in Decision 5 (per-major version
  gate, frozen-and-served old snapshot, windowless cutover only for
  contracts with no persisted or external old-major carrier).
- JSON Resume import is documented-lossy (unknown fields and incomplete
  entries drop silently); raw original-document retention is a future
  capture/ingest unit.
- No offer / counter-offer contract exists or is planned: terms are talked
  through by the parties and their own agents in the chat, and matchwire holds
  no structured record of them. The only agreement record is the fact that the
  parties agreed on conditions no job carries (“Agreed on terms independent of a posting”),
  which has no free-text content and needs no canonical document contract.
