import { impressions, organizations } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  maintainCapturePartitions,
  PARTITION_LOOKAHEAD_MONTHS,
  type PartitionMaintenanceOptions,
} from "./partition-maintenance";

/**
 * ADR-0114 tests `capture:partition_maintenance`
 * against a real database: idempotent pre-creation of monthly partitions,
 * detach-only retention (rows survive in the detached table), and the
 * `retentionMonths: null` default detaching nothing.
 */

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});

/** First instant of the UTC month `offset` months from `base`. */
function monthUtc(base: Date, offset: number): Date {
  return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + offset, 1));
}

/** `impressions_YYYYMM` for a UTC month start. */
function partitionName(month: Date): string {
  return `impressions_${month.getUTCFullYear()}${`${month.getUTCMonth() + 1}`.padStart(2, "0")}`;
}

/** `notification_deliveries_YYYYMM` for a UTC month start. */
function deliveriesPartitionName(month: Date): string {
  return `notification_deliveries_${month.getUTCFullYear()}${`${month.getUTCMonth() + 1}`.padStart(2, "0")}`;
}

/** `candidacy_transitions_YYYYMM` for a UTC month start. */
function transitionsPartitionName(month: Date): string {
  return `candidacy_transitions_${month.getUTCFullYear()}${`${month.getUTCMonth() + 1}`.padStart(2, "0")}`;
}

async function attachedPartitions(parent = "impressions"): Promise<string[]> {
  const result = await t.db.execute(sql`
    SELECT c.relname AS name
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = ${`public.${parent}`}::regclass
    ORDER BY c.relname
  `);
  return (result.rows as { name: string }[]).map((row) => row.name);
}

function registryWithRetention(retentionMonths: number | null): PartitionMaintenanceOptions {
  return {
    registry: {
      impressions: { tier: "partitioned", partitionKey: "occurred_at", retentionMonths },
    },
  };
}

function impressionRow(occurredAt: Date) {
  return {
    organizationId: organizationId,
    provenance: "observed" as const,
    occurredAt,
    viewerToken: crypto.randomUUID(),
    itemKind: "job" as const,
    itemRef: crypto.randomUUID(),
    surface: "match",
    rank: 0,
    setHash: "a".repeat(64),
    rankerVersion: "match:content-rrf:1",
  };
}

describe("pre-creation (current month +2, idempotent)", () => {
  it("creates missing months through the lookahead and re-runs as a no-op", async () => {
    // A future clock makes months the migration did not pre-create.
    // Every partitioned parent of the registry (impressions,
    // notification_deliveries and candidacy_transitions) gets its months in
    // one run, in registry order.
    const future = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 3, 15));
    const expected = [
      ...[0, 1, 2].map((offset) => partitionName(monthUtc(future, offset))),
      ...[0, 1, 2].map((offset) => deliveriesPartitionName(monthUtc(future, offset))),
      ...[0, 1, 2].map((offset) => transitionsPartitionName(monthUtc(future, offset))),
    ];
    expect(PARTITION_LOOKAHEAD_MONTHS).toBe(2);
    expect(await attachedPartitions()).not.toContain(expected[0]);

    const firstRun = await maintainCapturePartitions(t.db, { now: future });
    expect(firstRun.created).toEqual(expected);
    expect(firstRun.skipped).toEqual([]);
    expect(firstRun.detached).toEqual([]);
    const attachedByParent: Record<string, string[]> = {
      impressions_: await attachedPartitions(),
      notification_deliveries_: await attachedPartitions("notification_deliveries"),
      candidacy_transitions_: await attachedPartitions("candidacy_transitions"),
    };
    for (const name of expected) {
      const prefix = Object.keys(attachedByParent).find((p) => name.startsWith(p));
      expect(prefix, name).toBeDefined();
      expect(attachedByParent[prefix as string]).toContain(name);
    }

    const secondRun = await maintainCapturePartitions(t.db, { now: future });
    expect(secondRun).toEqual({ created: [], skipped: [], detached: [] });
  });

  it("skips a month whose range already holds rows in the DEFAULT partition", async () => {
    const future = new Date(Date.UTC(new Date().getUTCFullYear() + 2, 7, 15));
    // Out-of-range write lands in impressions_default (the ADR-0072 posture)…
    await t.db.insert(impressions).values(impressionRow(future));
    const located = await t.db.execute(
      sql`SELECT tableoid::regclass::text AS p FROM impressions WHERE occurred_at = ${future}`,
    );
    expect(first(located.rows)).toEqual({ p: "impressions_default" });

    // …so that month cannot be created any more: the cron records the skip
    // instead of failing the whole run, and later months still get created —
    // including the other parents', whose DEFAULT partitions hold no rows.
    const run = await maintainCapturePartitions(t.db, { now: future });
    expect(run.skipped).toEqual([partitionName(monthUtc(future, 0))]);
    expect(run.created).toEqual([
      ...[1, 2].map((offset) => partitionName(monthUtc(future, offset))),
      ...[0, 1, 2].map((offset) => deliveriesPartitionName(monthUtc(future, offset))),
      ...[0, 1, 2].map((offset) => transitionsPartitionName(monthUtc(future, offset))),
    ]);
  });
});

describe("retention detach (never DROP, rows survive)", () => {
  it("detaches partitions wholly older than the window and keeps every row readable", async () => {
    const now = new Date();
    // Backfill partitions for three past months via a past clock…
    const past = monthUtc(now, -3);
    await maintainCapturePartitions(t.db, { now: past });
    const oldPartition = partitionName(past);
    expect(await attachedPartitions()).toContain(oldPartition);
    // …and land a row in the oldest one.
    await t.db.insert(impressions).values(impressionRow(new Date(past.getTime() + 60_000)));
    expect(await t.db.select().from(impressions)).toHaveLength(1);

    const run = await maintainCapturePartitions(t.db, {
      now,
      ...registryWithRetention(2),
    });
    expect(run.detached).toContain(oldPartition);

    // Detached — no longer attached, invisible via the parent…
    expect(await attachedPartitions()).not.toContain(oldPartition);
    expect(await t.db.select().from(impressions)).toHaveLength(0);
    // …but the table still exists with ALL rows (detach-only retention).
    const survivors = await t.db.execute(
      sql.raw(`SELECT count(*)::int AS n FROM "${oldPartition}"`),
    );
    expect(first(survivors.rows)).toEqual({ n: 1 });

    // Idempotent: a re-run detaches nothing further.
    const rerun = await maintainCapturePartitions(t.db, {
      now,
      ...registryWithRetention(2),
    });
    expect(rerun.detached).toEqual([]);
  });

  it("detaches nothing when retentionMonths is null (the Stage1 default)", async () => {
    const now = new Date();
    await maintainCapturePartitions(t.db, { now: monthUtc(now, -6) });
    const before = await attachedPartitions();
    const run = await maintainCapturePartitions(t.db, {
      now,
      ...registryWithRetention(null),
    });
    expect(run.detached).toEqual([]);
    expect(await attachedPartitions()).toEqual(expect.arrayContaining(before));
  });

  it("never touches the DEFAULT partition even under retention", async () => {
    const run = await maintainCapturePartitions(t.db, {
      now: new Date(),
      ...registryWithRetention(1),
    });
    expect(run.detached).not.toContain("impressions_default");
    expect(await attachedPartitions()).toContain("impressions_default");
  });
});
