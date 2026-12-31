import { listSchemaTableColumns } from "./erasure-coverage";
import { listSchemaTables } from "./schema-tables";

/**
 * Capture-layer growth classification (ADR-0114): every append-only table —
 * the DECLARED set `APPEND_ONLY_TABLES` below (the `forbid_mutation` tables)
 * — must declare how its unbounded growth is controlled —
 *
 * - `partitioned`   — a monthly `PARTITION BY RANGE (occurred_at)` parent;
 *                     the `capture:partition_maintenance` cron pre-creates
 *                     child months and (only when `retentionMonths` is set)
 *                     detaches expired ones. Children are `<table>_YYYYMM`
 *                     plus `<table>_default` (UTC month boundaries).
 * - `deferred`      — conversion planned (reason + follow-up issue recorded).
 * - `unpartitioned` — deliberately left as a plain heap (reason recorded —
 *                     low growth, or a structural reason such as the
 *                     `notification_dedupe` composite-PK lock).
 *
 * Three append-only vocabularies live in `schema.ts`, and only the first is
 * this registry's universe: (1) capture — a DB trigger refuses UPDATE/DELETE;
 * (2) choke discipline — the staff decision-record ledger: no trigger, because
 * its persons/organizations CASCADE must run, so the writers alone hold the
 * line; (3) versioned / upsert-ignore rows (the brief and default versions,
 * the compile-residue log) that are append-only by write discipline but
 * DELETABLE with their owner.
 *
 * `retentionMonths` is detach-only semantics — partitions wholly older than
 * the window are DETACHed, never DROPped, and rows are never deleted
 * (ADR-0064/0093). The default everywhere is `null` (keep forever); Stage1
 * sets no retention. Only a `partitioned` table can ever carry a value.
 *
 * The DB-free coverage test (`capture-partition-registry.test.ts`, the
 * erasure-coverage pattern of ADR-0092) fails the PR when the declaration,
 * the migrations' trigger DDL, and the schema's capture-column expansion
 * disagree in any direction, or when a registry key goes stale.
 */

/**
 * The append-only universe, DECLARED: every table the migrations lock with a
 * `forbid_mutation` trigger. The declaration is the source of truth;
 * `listCaptureTables` (trigger DDL) and `listCaptureColumnTables`
 * (`captureColumns` expansion) cross-verify it, so a trigger without a
 * declaration, a declaration without a trigger, and a capture-shaped table
 * without a declaration all fail by name.
 */
export const APPEND_ONLY_TABLES = [
  "agent_activity_events",
  "availability_signals",
  "candidacy_transitions",
  "consent_records",
  "contact_share_records",
  "delegation_consumptions",
  "disclosure_events",
  "disclosure_policy_records",
  "impressions",
  "interests",
  "interview_confirmations",
  "legal_acceptances",
  "match_outcomes",
  "material_consent_records",
  "notification_dedupe",
  "notification_deliveries",
  "verification_annotations",
] as const;
export type AppendOnlyTable = (typeof APPEND_ONLY_TABLES)[number];

export type CapturePartitionEntry =
  | {
      tier: "partitioned";
      /** The RANGE partition key — must be part of the table's PK. */
      partitionKey: "occurred_at";
      retentionMonths: number | null;
    }
  | { tier: "deferred"; reason: string; retentionMonths: null }
  | { tier: "unpartitioned"; reason: string; retentionMonths: null };

export const CAPTURE_PARTITION_REGISTRY = {
  impressions: {
    // Fastest growth (one row per shown result, exposure-or-fail) and the
    // structurally safest conversion: zero inbound FKs, no partial UNIQUEs.
    tier: "partitioned",
    partitionKey: "occurred_at",
    retentionMonths: null,
  },
  notification_deliveries: {
    // Recipient×channel×publish growth: the dedupe partial UNIQUE
    // moved to the `notification_dedupe` lock ledger and the three attempt
    // tables' FKs became opaque refs, clearing both conversion blockers.
    tier: "partitioned",
    partitionKey: "occurred_at",
    retentionMonths: null,
  },
  notification_dedupe: {
    tier: "unpartitioned",
    reason:
      "the global dedupe lock uses a composite primary key; partitioning would reopen the parent-UNIQUE problem the ledger exists to solve",
    retentionMonths: null,
  },
  candidacy_transitions: {
    // One row per lifecycle transition (a tier slower than impressions) and
    // the same structurally safe conversion: zero inbound FKs, no partial
    // UNIQUEs.
    tier: "partitioned",
    partitionKey: "occurred_at",
    retentionMonths: null,
  },
  interests: {
    tier: "unpartitioned",
    reason: "bounded by deliberate human/agent intent verbs, not by result rendering",
    retentionMonths: null,
  },
  availability_signals: {
    tier: "unpartitioned",
    reason: "one row per mobility change — low frequency per person",
    retentionMonths: null,
  },
  match_outcomes: {
    tier: "unpartitioned",
    reason: "one row per mutual-interest resolution — orders of magnitude below impressions",
    retentionMonths: null,
  },
  verification_annotations: {
    tier: "unpartitioned",
    reason: "one row per verification event on a claim — bounded by profile edits, not traffic",
    retentionMonths: null,
  },
  consent_records: {
    tier: "unpartitioned",
    reason:
      "low growth, and the ADR-0067 fold reads the whole stream without a organization predicate — never partition on a organization axis (time-range stays available if volume demands)",
    retentionMonths: null,
  },
  material_consent_records: {
    tier: "unpartitioned",
    reason:
      "bounded by deliberate human consent verbs on the candidate's own materials, and the ADR-0159 fold reads the person's whole stream — the consent_records posture",
    retentionMonths: null,
  },
  contact_share_records: {
    tier: "unpartitioned",
    reason:
      "at most one row per (person, company, contact subject) by UNIQUE — bounded by formed pairs, orders of magnitude below exposure volume",
    retentionMonths: null,
  },
  disclosure_policy_records: {
    tier: "unpartitioned",
    reason:
      "one row per policy change per (person, subject) — a handful of rows per person over their whole tenure, orders of magnitude below exposure volume",
    retentionMonths: null,
  },
  legal_acceptances: {
    tier: "unpartitioned",
    reason:
      "a handful of rows per account creation (one per configured document) plus rare re-acceptance on revision — bounded by sign-ups, orders of magnitude below exposure volume",
    retentionMonths: null,
  },
  disclosure_events: {
    tier: "unpartitioned",
    reason: "one row per cross-organization disclosure — gated, far below exposure volume",
    retentionMonths: null,
  },
  agent_activity_events: {
    tier: "unpartitioned",
    reason:
      "one row per (organization, person, kind, job) — the dedupe UNIQUE; bounded by persons × published jobs × kinds",
    retentionMonths: null,
  },
  interview_confirmations: {
    tier: "unpartitioned",
    reason:
      "one lifetime row per candidacy's first confirm — bounded by confirmed first meetings, orders of magnitude below impressions",
    retentionMonths: null,
  },
  delegation_consumptions: {
    tier: "unpartitioned",
    reason: "one row per coordinator slot answer — bounded by proposed interview slots",
    retentionMonths: null,
  },
} as const satisfies Record<AppendOnlyTable, CapturePartitionEntry>;

export type CapturePartitionRegistry = Record<string, CapturePartitionEntry>;

/**
 * The append-only tables as the migrations define them: every table with a
 * `forbid_mutation` trigger, nothing else. Derived from `drizzle/*.sql` and
 * held against `APPEND_ONLY_TABLES` in both directions — the DDL
 * cross-verifies the declaration, the same derive-from-migration-SQL stance as
 * the other coverage gates.
 */
export function listCaptureTables(migrationsSql: string): string[] {
  const tables = new Set<string>();
  // Replayed in chain order (the chain is forward-only): a CREATE adds the
  // table; a trigger rename moves it (Postgres renames no dependent object, so
  // the migration renames the trigger explicitly); a DROP TABLE removes it
  // together with the trigger it carried.
  for (const match of migrationsSql.matchAll(
    /CREATE TRIGGER "([a-z0-9_]+)_forbid_mutation"|ALTER TRIGGER "([a-z0-9_]+)_forbid_mutation" ON "[a-z0-9_]+" RENAME TO "([a-z0-9_]+)_forbid_mutation"|DROP TABLE (?:"public"\.)?"([a-z0-9_]+)"/g,
  )) {
    const [, created, renamedFrom, renamedTo, dropped] = match;
    if (created !== undefined) tables.add(created);
    if (renamedFrom !== undefined && renamedTo !== undefined) {
      tables.delete(renamedFrom);
      tables.add(renamedTo);
    }
    if (dropped !== undefined) tables.delete(dropped);
  }
  return [...tables].sort();
}

/**
 * The tables whose columns expand `captureColumns` / `orgCaptureColumns`
 * (`provenance` + `occurred_at`), read from the drizzle schema: a table shaped
 * like capture must be declared append-only, whatever the migrations say.
 */
export function listCaptureColumnTables(): string[] {
  return Object.entries(listSchemaTableColumns())
    .filter(([, columns]) => columns.includes("provenance") && columns.includes("occurred_at"))
    .map(([table]) => table)
    .sort();
}

export interface AppendOnlyDeclarationGap {
  table: string;
  kind:
    | "declaration_without_trigger"
    | "trigger_without_declaration"
    | "capture_columns_without_declaration";
}

/**
 * Hold the declaration against its two cross-checks, by name in every
 * direction: the trigger DDL (`listCaptureTables`) must match it exactly,
 * and every capture-shaped table (`listCaptureColumnTables`) must be in it.
 */
export function findAppendOnlyDeclarationGaps(input: {
  declared: readonly string[];
  triggerTables: readonly string[];
  captureColumnTables: readonly string[];
}): AppendOnlyDeclarationGap[] {
  const declared = new Set(input.declared);
  const triggered = new Set(input.triggerTables);
  const gaps: AppendOnlyDeclarationGap[] = [];
  for (const table of [...declared].sort()) {
    if (!triggered.has(table)) gaps.push({ table, kind: "declaration_without_trigger" });
  }
  for (const table of [...triggered].sort()) {
    if (!declared.has(table)) gaps.push({ table, kind: "trigger_without_declaration" });
  }
  for (const table of [...input.captureColumnTables].sort()) {
    if (!declared.has(table)) gaps.push({ table, kind: "capture_columns_without_declaration" });
  }
  return gaps;
}

export interface CapturePartitionGap {
  table: string;
  kind: "unclassified_table" | "stale_registry_key";
  message: string;
}

/**
 * DB-free coverage: every capture table (per the migrations) must be
 * classified, and every registry key must still be a real schema.ts table.
 * Empty result = full coverage.
 */
export function findCapturePartitionGaps(
  migrationsSql: string,
  registry: CapturePartitionRegistry = CAPTURE_PARTITION_REGISTRY,
): CapturePartitionGap[] {
  const gaps: CapturePartitionGap[] = [];
  const classified = new Set(Object.keys(registry));
  for (const table of listCaptureTables(migrationsSql)) {
    if (!classified.has(table)) {
      gaps.push({
        table,
        kind: "unclassified_table",
        message: `capture table "${table}" is missing from CAPTURE_PARTITION_REGISTRY — classify its growth tier (partitioned/deferred/unpartitioned, ADR-0114) before merging`,
      });
    }
  }
  const schemaTables = new Set(listSchemaTables());
  for (const key of classified) {
    if (!schemaTables.has(key)) {
      gaps.push({
        table: key,
        kind: "stale_registry_key",
        message: `CAPTURE_PARTITION_REGISTRY key "${key}" no longer resolves to a src/schema.ts table — remove or rename the entry`,
      });
    }
  }
  return gaps.sort((a, b) => a.table.localeCompare(b.table));
}
