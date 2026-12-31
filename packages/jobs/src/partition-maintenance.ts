import {
  type AnyDb,
  CAPTURE_PARTITION_REGISTRY,
  type CapturePartitionRegistry,
} from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";
import { sql } from "drizzle-orm";

/**
 * Daily maintenance of the capture layer's monthly RANGE partitions
 * (ADR-0114). Two idempotent operations over every `partitioned`
 * entry of {@link CAPTURE_PARTITION_REGISTRY}:
 *
 * 1. **Pre-create**: ensure a child partition exists for the current UTC
 *    month through +{@link PARTITION_LOOKAHEAD_MONTHS} (`<table>_YYYYMM`).
 *    A month whose range already holds rows in the DEFAULT partition is
 *    SKIPPED — Postgres would refuse the creation, and the append-only
 *    trigger forbids moving the rows out; they stay readable via the parent.
 * 2. **Retention detach** (only when `retentionMonths` is set — Stage1 sets
 *    none): DETACH partitions wholly older than the window. Never DROP,
 *    never DELETE — the detached table keeps every row (ADR-0114's
 *    detach-only semantics; plain DETACH, since CONCURRENTLY is unavailable
 *    with a DEFAULT partition).
 *
 * Cross-organization, cron-fired, stateless (the recheck-revocation posture).
 * DDL requires table ownership: the worker's connection runs as the table
 * owner (the standard deployment posture).
 */

/** The Graphile task identifier (crontab + task list). */
export const PARTITION_MAINTENANCE_TASK = "capture:partition_maintenance";

/**
 * Daily at 17:00 UTC = 02:00 JST — deep-night JST (ADR-0198 maintenance class),
 * offset from the 01:30 JST revocation recheck. UTC value, JST intent.
 */
export const PARTITION_MAINTENANCE_SCHEDULE = "0 17 * * *";
export const PARTITION_MAINTENANCE_CRON = `${PARTITION_MAINTENANCE_SCHEDULE} ${PARTITION_MAINTENANCE_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** Pre-create through the current month plus this many months. */
export const PARTITION_LOOKAHEAD_MONTHS = 2;

export interface PartitionMaintenanceResult {
  /** Child partitions created this run (`table_YYYYMM`). */
  created: string[];
  /** Months skipped because the DEFAULT partition holds rows in their range. */
  skipped: string[];
  /** Partitions detached this run (rows retained in the detached table). */
  detached: string[];
}

export interface PartitionMaintenanceOptions {
  /** Injectable clock (tests); defaults to now. */
  now?: Date;
  /** Injectable registry (tests); defaults to the real one. */
  registry?: CapturePartitionRegistry;
}

function monthStartUtc(date: Date, offsetMonths = 0): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offsetMonths, 1));
}

/** `YYYYMM` for a UTC month start. */
function monthKey(month: Date): string {
  return `${month.getUTCFullYear()}${`${month.getUTCMonth() + 1}`.padStart(2, "0")}`;
}

/** Partition bound literal — an unambiguous UTC timestamptz. */
function boundLiteral(month: Date): string {
  return `${month.getUTCFullYear()}-${`${month.getUTCMonth() + 1}`.padStart(2, "0")}-01 00:00:00+00`;
}

/**
 * Schema-qualified, double-quoted identifier assembled from registry keys
 * (code-owned). Qualified so existence checks and DDL agree regardless of
 * the worker connection's search_path.
 */
function ident(name: string): string {
  return `"public"."${name.replaceAll('"', '""')}"`;
}

function partitionUpperBound(name: string, table: string) {
  const key = name.slice(table.length + 1);
  const month = new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(4, 6)) - 1, 1));
  const upperBound = monthStartUtc(month, 1);
  return upperBound;
}

export async function maintainCapturePartitions(
  db: AnyDb,
  options: PartitionMaintenanceOptions = {},
): Promise<PartitionMaintenanceResult> {
  const now = options.now ?? new Date();
  const registry = options.registry ?? CAPTURE_PARTITION_REGISTRY;
  const result: PartitionMaintenanceResult = { created: [], skipped: [], detached: [] };

  for (const [table, entry] of Object.entries(registry)) {
    if (entry.tier !== "partitioned") continue;
    if (
      entry.retentionMonths !== null &&
      (!Number.isInteger(entry.retentionMonths) || entry.retentionMonths < 1)
    ) {
      // A zero/negative window would detach the CURRENT month — new writes
      // would then route to DEFAULT forever (the detached name blocks
      // re-creation). Refuse loudly instead.
      throw new Error(
        `capture partition registry: ${table}.retentionMonths must be a positive integer or null, got ${entry.retentionMonths}`,
      );
    }

    // 1. Pre-create current..+lookahead (idempotent: existing names skip).
    for (let offset = 0; offset <= PARTITION_LOOKAHEAD_MONTHS; offset += 1) {
      const month = monthStartUtc(now, offset);
      const name = `${table}_${monthKey(month)}`;
      const exists = await db.execute(
        sql`SELECT to_regclass(${`public.${name}`}) IS NOT NULL AS exists`,
      );
      if ((exists.rows[0] as { exists: boolean }).exists) continue;
      const from = boundLiteral(month);
      const to = boundLiteral(monthStartUtc(now, offset + 1));
      // A row already sitting in DEFAULT inside this range makes the CREATE
      // impossible (and forbid_mutation forbids repartitioning it) — skip.
      const defaultHasRows = await db.execute(
        sql.raw(
          `SELECT EXISTS (SELECT 1 FROM ONLY ${ident(`${table}_default`)} ` +
            `WHERE occurred_at >= '${from}' AND occurred_at < '${to}') AS blocked`,
        ),
      );
      if ((defaultHasRows.rows[0] as { blocked: boolean }).blocked) {
        result.skipped.push(name);
        continue;
      }
      await db.execute(
        sql.raw(
          `CREATE TABLE IF NOT EXISTS ${ident(name)} PARTITION OF ${ident(table)} ` +
            `FOR VALUES FROM ('${from}') TO ('${to}')`,
        ),
      );
      result.created.push(name);
    }

    // 2. Retention detach — only when the registry sets a window.
    if (entry.retentionMonths === null) continue;
    const cutoff = monthStartUtc(now, -entry.retentionMonths);
    const attached = await db.execute(sql`
      SELECT c.relname AS name
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = ${`public.${table}`}::regclass
        AND c.relname ~ ${`^${table}_[0-9]{6}$`}
      ORDER BY c.relname
    `);
    for (const { name } of attached.rows as { name: string }[]) {
      const upperBound = partitionUpperBound(name, table);
      if (upperBound.getTime() > cutoff.getTime()) continue;
      // Plain DETACH (short exclusive lock): CONCURRENTLY is unavailable
      // while a DEFAULT partition exists. Rows stay in the detached table.
      await db.execute(sql.raw(`ALTER TABLE ${ident(table)} DETACH PARTITION ${ident(name)}`));
      result.detached.push(name);
    }
  }

  return result;
}
