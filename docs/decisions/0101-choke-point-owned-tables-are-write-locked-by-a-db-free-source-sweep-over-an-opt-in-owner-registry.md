# 0101 — Choke-point-owned tables are write-locked by a DB-free source sweep over an opt-in owner registry

Status: Accepted (2026-07-08)

## Context

The repo's data discipline routes every sensitive write through ONE choke
point per domain (consent ADR-0067, notifications ADR-0068, messaging
ADR-0069, impressions ADR-0072, credentials ADR-0073, audit trail ADR-0080,
job postings ADR-0082, interests ADR-0084, candidacies ADR-0089, org
membership ADR-0091, erasure ADR-0092, verification ADR-0096 — 14 systems).
But `packages/db/src/index.ts` re-exports the whole schema
(`export * from "./schema"`), deliberately: direct table READS from the web
tier are a sanctioned pattern (ADR-0077). The side effect is that every
table object is public API for WRITES too — a direct
`.insert(<table>)` from any layer compiles, lints, and merges. A quality audit confirmed exactly zero automated enforcement across all 14
systems, and found one real bypass in the tree (the saved-search fan-out
writing `impressions` directly). We corrected that bypass. With the tree verified
violation-free, the cheap moment to make that state permanent is now.

The repo already has the pattern: `rls-coverage.ts` (ADR-0070) and
`erasure-coverage.ts` (ADR-0092) are DB-free vitest gates in the unit lane
(`pnpm test`), merge-blocking via the CI `check` job.

## Decision

- **An opt-in owner registry** `CHOKE_WRITE_PROTECTION`
  (`packages/db/src/choke-write-coverage.ts`) maps each choke-point-owned
  SQL table name to the repo-relative module path(s) allowed to write it,
  with its ADR basis. Multiple owners are the audited legitimate second
  paths (e.g. `org_memberships` ← `org.ts` + `staff-invitations.ts`;
  `match_outcomes` ← `interests.ts` + `candidacies.ts`), never a
  convenience allowlist. Registration is opt-in per ADR-backed system —
  NOT an exhaustive all-tables classification (that review pressure
  already exists via `PERSON_ERASURE_CLASSIFICATION`).
- **Drizzle export identifiers are derived, not hardcoded**: reflection
  over `src/schema.ts` (`is(value, PgTable)` + `getTableConfig`) maps SQL
  names to export names, so a table rename retargets the detector
  automatically, and a stale registry key fails the gate by name.
- **The detector is a regex over real source**: for each protected table,
  `\.(insert|update|delete)\(\s*(schema\.)?<export>\s*\)` — the drizzle
  write verbs always take the table object as their single argument, so
  `createHash().update(data)` / `Map#delete(key)` cannot match
  structurally. A match outside the owning module(s) fails `pnpm test`
  with the file, table, verb, and line.
- **Scope**: `apps/*/{app,src}/**` + `packages/*/src/**` `*.ts(x)`,
  excluding tests (`*.test.ts(x)`, `*.integration.test.ts`), the db test
  harness (`packages/db/src/testing/`), the isolated MCP world's fixture
  initializer (`apps/backend/src/testing/quality-world.ts`, ADR-0224), db bootstrap/seed scripts
  (`packages/db/src/scripts/`), the e2e app, and build artifacts. Owner
  paths must themselves exist in scope — a choke-module rename must update
  the registry.
- **Gate placement**: `choke-write-coverage.test.ts` runs in the DB-free
  unit lane (`pnpm test`, no DB, no env), hence merge-blocking through the
  existing CI `check` job — no new lane, no CI change.
- **Known limits (accepted)**: aliased imports, destructuring renames, and
  raw-SQL writes are not detected — the audit found zero raw-SQL writes
  (every `execute(sql` site is SELECT/set_config), and those paths stay on
  review discipline plus the real-DB integration suites (`db-int`). This sweep is defense in depth, not the sole barrier.

A new choke-point system's tables MUST be registered in
`CHOKE_WRITE_PROTECTION` in the same PR that ships the choke point; a new
writer of a protected table must be argued in review and added to
`owners`.

## Alternatives considered

- **Biome grit plugin** — grit expresses AST patterns with per-plugin file
  `includes`, but cannot express a data-driven "table X → owner file Y"
  map; the best it can do is "no drizzle writes outside `packages/db`",
  which misses internal bypasses within the package. Rejected.
- **AST analysis (ts-morph)** — would follow aliased imports, but adds a
  heavy dependency; both precedent gates work with regexes, and the
  drizzle write form (`.verb(table)`) is regular enough for high
  precision. Rejected; limits documented instead.
- **Un-exporting the schema tables** — would make direct writes a type
  error, but breaks the sanctioned direct-read pattern (ADR-0077 web
  loaders, the rag layer's `chunks`). Rejected.
- **Exhaustive posture classification for every table**
  (erasure-coverage style) — double classification-maintenance cost for
  no marginal review pressure; new tables already face
  `PERSON_ERASURE_CLASSIFICATION`. Opt-in registry adopted instead.

## Consequences

- A direct write to a protected table outside its owning module is now an
  unmergeable PR; the automated check now runs on every PR.
- Adding a legitimate second writer is a one-line, ADR-argued registry
  edit; adding a new choke-point system is a few registry lines in the
  same PR.
- The registry is also live documentation of who may write what, next to
  the code it governs.
