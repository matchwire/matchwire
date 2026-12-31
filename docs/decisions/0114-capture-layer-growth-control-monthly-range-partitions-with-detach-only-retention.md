# 0114 — Capture-layer growth control: monthly range partitions with detach-only retention

Status: Accepted (2026-07-19, revised 2026-07-20, 2026-12-28)

## Context

The capture layer (ADR-0064) is append-only by design: every exposure,
consent, notification delivery, and lifecycle transition is a row that is
never updated or deleted. That makes unbounded growth structural, not
accidental. The fastest-growing table is `impressions` (one row per shown
result, exposure-or-fail per ADR-0072, written from rag/mcp/web/jobs), and
converting a table to partitions after it is large means a full-copy + swap
under load — a semi-one-way door that is cheap only while data is small, as the database audit found. Everything shares one Postgres
(OLTP + vector + BM25 + graphile_worker), so the first thing runaway capture
growth squeezes is every other workload.

One prior decision constrains the shape of any answer: ADR-0093's Stage1
posture is that erasure means token unlink — capture rows are never deleted.

## Decision

- **Time-based declarative partitioning, monthly, on `occurred_at`.** Capture
  tables classified `partitioned` are native `PARTITION BY RANGE
(occurred_at)` parents with one child per calendar month (UTC boundaries,
  children named `<table>_YYYYMM`) plus a `DEFAULT` child (`<table>_default`).
  No extension (pg_partman) — the maintenance surface is two idempotent
  operations, small enough to own. `impressions` converted first (referenced
  by zero FKs, no partial UNIQUEs, fastest growth), then
  `candidacy_transitions` (same safe shape) and
  `notification_deliveries` (the structurally hard case, see the
  inbound-FK and UNIQUE bullets below).
- **A declared set is the universe; a tier registry classifies it.**
  `APPEND_ONLY_TABLES` (`packages/db/src/capture-partition-registry.ts`)
  declares every append-only table — the `forbid_mutation` tables — and
  `CAPTURE_PARTITION_REGISTRY`,
  keyed by exactly that set at the type level, classifies each as
  `partitioned`, `deferred` (conversion planned, reason recorded), or
  `unpartitioned` (reason recorded — low growth, or a structural reason such
  as the `notification_dedupe` composite-PK lock), each with a
  `retentionMonths: number | null`. The declaration is cross-verified in both
  directions by the migrations' trigger DDL (replayed forward through renames
  and `DROP TABLE`) and by the schema's `captureColumns` expansion: a DB-free
  coverage test (the erasure-coverage pattern, ADR-0092) fails the PR by name
  on a trigger without a declaration, a declaration without a trigger, or a
  capture-shaped table without a declaration, and a real-database test holds
  the live `pg_trigger` catalog to the same set.
- **Retention is detach, never DROP or DELETE.** The maintenance cron
  (`capture:partition_maintenance`, daily, graphile_worker) pre-creates
  monthly partitions through the current month +2, and — only for tables
  whose `retentionMonths` is set — detaches partitions wholly older than the
  window. Detached tables are left in place with all rows: append-only
  auditability survives retirement, and archival/off-loading of detached
  tables is a later, separate decision. The default for every table is
  `retentionMonths: null` (keep forever); Stage1 sets no retention anywhere.
  This governs tables in use. A separate decision covers the two unused
  tables that migration 0292 drops (ADR-0080).
- **`consent_records` must never be partitioned on an organization axis.**
  ADR-0067's consent fold reads the stream without an organization predicate
  (cross-organization by design); an organization-keyed partition scheme would
  turn that read into an every-partition scan and invite organization-scoped
  pruning assumptions the fold does not satisfy. Time-range partitioning
  remains available if consent volume ever demands it.
- **Access is parent-only.** Indexes, the FK, and the `forbid_mutation`
  trigger are declared on the partitioned parent and cascade to every child;
  application code addresses only the parent — children are an
  implementation detail of growth control. So does later DDL: a column, a
  `DROP NOT NULL` or a CHECK added to the parent recurses to every child
  (`notification_deliveries.job_id`, the `candidacy_transitions` seat axis),
  so widening a partitioned table never needs a second copy+swap — and a
  CHECK on the parent names its columns bare, because a table-qualified
  column does not resolve inside a child. The partition key must
  join the PK, so partitioned capture tables carry a composite
  `(id, occurred_at)` PK — `id` alone stays unique in practice (uuid) but is
  no longer DB-enforced globally.
- **Inbound FKs become opaque references; a parent never carries them
  inward.** A conversion first verifies zero inbound FKs on `id`
  (impressions, candidacy_transitions) or DROPs them into opaque ref columns
  (the webhook/email/push attempt tables' `notification_delivery_id`
  — the `candidacy_id` pattern). A composite `(id, occurred_at)` FK was
  rejected: it forces `occurred_at` denormalization into mutable tables and
  an inbound FK makes retention-by-DETACH validate (or fail on) referencing
  rows — structurally colliding with this ADR's retention mechanism.
  Integrity stays with the choke-point writers, and capture rows are
  append-only, so orphans cannot arise; once detach becomes real, references
  into a detached month simply stop joining — consistent with retirement.
- **A partition-incompatible UNIQUE moves to a lock ledger, never weakens.**
  A parent UNIQUE must include the partition key; when a table's uniqueness
  semantics are time-independent (the ADR-0068 dedupe key), scoping them to
  the partition month is a silent behavior change and is rejected. The
  invariant moves to a dedicated narrow, non-partitioned ledger whose PK is
  the global unique (`notification_dedupe`), written in the same
  transaction by the same choke point; the parent keeps a non-unique lookup
  index. The ledger itself is never partitioned — the global UNIQUE is its
  reason to exist.
- **Write availability beats range strictness.** Out-of-range `occurred_at`
  values land in the `DEFAULT` partition instead of erroring — an
  impressions INSERT failure would reject the search response itself
  (exposure-or-fail, ADR-0072). The cron therefore skips creating any month
  whose range already has rows sitting in `DEFAULT` (Postgres would reject
  the creation, and `forbid_mutation` forbids moving rows out); those rows
  simply stay readable through the parent.
- **Fold reads stay as they are.** The consent/interest/verification folds
  read full streams through choke points; if a fold ever gets slow, the fix
  is a snapshot/checkpoint row added behind the same choke point — no caller
  changes. This decision deliberately does not touch them.

## Alternatives considered

- **pg_partman** — the standard for pre-create + retention, but it adds an
  extension every self-host must carry, for what is here two small idempotent
  statements in an existing cron framework.
- **BRIN indexes instead of partitioning** — cheapens reads but creates no
  structural unit of growth control (nothing to detach or archive); does not
  answer the issue.
- **Organization-axis (LIST/HASH) partitioning** — the multi-tenant textbook
  move, but it collides with the ADR-0067 cross-organization consent fold and
  the growth axis is time, not organizations.
- **Retention as row DELETE (TTL job)** — it contradicts the append-only
  trigger. Detach keeps every row readable while removing it from the hot
  table.
- **No DEFAULT partition (error on out-of-range)** — stricter, and it would
  keep `DETACH CONCURRENTLY` available, but a missing partition would surface
  as a refused search response. Availability wins; see Consequences for the
  trade.
- **Wait for Stage2** — explicitly rejected by the issue: conversion cost
  scales with table size, and the capture layer only grows.

## Consequences

- `impressions` (and later conversions) stop being single ever-growing heaps;
  a future retention or archive decision becomes `ALTER TABLE … DETACH` plus
  file-level movement, not a mass DELETE fighting the append-only trigger.
- New capture tables must pick a tier at birth — the registry coverage test
  makes growth classification a reviewed decision instead of a default.
- `DETACH PARTITION CONCURRENTLY` is unavailable while a `DEFAULT` partition
  exists (Postgres restriction). Stage1 detaches nothing (all retention
  null), so this costs nothing today; when retention first becomes real,
  either accept the brief exclusive lock of plain DETACH or revisit the
  DEFAULT-partition decision then.
- Partition maintenance is DDL and needs table ownership: the worker's
  connection runs as the table owner (the standard deployment posture).
- Rows that land in `DEFAULT` for a far-future month block that month's
  partition creation permanently (the cron skips it); they stay readable via
  the parent, and the skip is visible in the task's result.
