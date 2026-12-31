import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { staffRecordViewer } from "./person-record-visibility";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transitionCandidacy } from "./candidacies";
import { type ImpressionInput, recordImpressions } from "./impressions";
import { publishNotification } from "./notifications";
import {
  candidacyTransitions,
  impressions,
  jobs,
  notificationDedupe,
  notificationDeliveries,
  organizations,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "./testing/harness";

/**
 * Real-database acceptance coverage (ADR-0114): `impressions`,
 * `candidacy_transitions`, and `notification_deliveries` are monthly
 * RANGE(occurred_at) partitioned parents — schema metadata, partition
 * routing, DEFAULT-partition write availability, and the parent-only access
 * posture (children carry no direct grants). The structural assertions are
 * parametrized over all parents; the routing tests go through each table's
 * real writer. The suite also pins the dedupe invariant the conversion
 * must NOT weaken: same key delivers once regardless of the occurred_at
 * month (the lock lives in the non-partitioned `notification_dedupe`
 * ledger).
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

interface PartitionedParent {
  table: string;
  /** Parent indexes that must survive the copy+swap, name -> ordered columns. */
  indexes: Record<string, string[]>;
}

const PARTITIONED_PARENTS: PartitionedParent[] = [
  {
    table: "impressions",
    indexes: {
      impressions_organization_id_item_kind_item_ref_occurred_at_idx: [
        "organization_id",
        "item_kind",
        "item_ref",
        "occurred_at",
      ],
    },
  },
  {
    table: "candidacy_transitions",
    indexes: {
      candidacy_transitions_candidacy_id_idx: ["candidacy_id"],
      candidacy_transitions_organization_id_idx: ["organization_id"],
      candidacy_transitions_subject_token_idx: ["subject_token"],
    },
  },
  {
    table: "notification_deliveries",
    indexes: {
      // The organization-free read indexes, plus the non-unique dedupe lookup
      // (the lock is the primary key of notification_dedupe).
      notification_deliveries_inbox_read_idx: ["kind", "channel", "recipient_token", "occurred_at"],
      notification_deliveries_kind_occurred_at_idx: ["kind", "occurred_at"],
      notification_deliveries_occurred_at_id_idx: ["occurred_at", "id"],
      notification_deliveries_dedupe_lookup_idx: [
        "recipient_token",
        "kind",
        "channel",
        "dedupe_key",
      ],
    },
  },
];

function row(overrides: Partial<ImpressionInput> = {}): ImpressionInput {
  return {
    viewerToken: crypto.randomUUID(),
    itemKind: "job",
    itemRef: crypto.randomUUID(),
    surface: "match",
    rank: 0,
    setHash: "a".repeat(64),
    rankerVersion: "match:content-rrf:1",
    score: 0.5,
    provenance: "observed",
    occurredAt: new Date(),
    ...overrides,
  };
}

/** `<table>_YYYYMM` for the UTC month of the given date. */
function monthPartition(table: string, date: Date): string {
  const y = date.getUTCFullYear();
  const m = `${date.getUTCMonth() + 1}`.padStart(2, "0");
  return `${table}_${y}${m}`;
}

describe.each(PARTITIONED_PARENTS)("$table partition metadata (schema)", ({ table, indexes }) => {
  it("is RANGE-partitioned on occurred_at", async () => {
    const result = await t.db.execute(sql`
      SELECT pt.partstrat AS strategy, a.attname AS key_column
      FROM pg_partitioned_table pt
      JOIN pg_class c ON c.oid = pt.partrelid
      JOIN unnest(pt.partattrs) AS k(attnum) ON true
      JOIN pg_attribute a ON a.attrelid = pt.partrelid AND a.attnum = k.attnum
      WHERE c.relname = ${table}
    `);
    expect(result.rows).toEqual([{ strategy: "r", key_column: "occurred_at" }]);
  });

  it("has the current month through +2 and a DEFAULT partition attached", async () => {
    const result = await t.db.execute(sql`
      SELECT c.relname AS name, c.relpartbound IS NOT NULL AS bounded
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = ${`public.${table}`}::regclass
      ORDER BY c.relname
    `);
    const names = (result.rows as { name: string }[]).map((r) => r.name);
    const now = new Date();
    for (const offset of [0, 1, 2]) {
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
      expect(names).toContain(monthPartition(table, month));
    }
    expect(names).toContain(`${table}_default`);
  });

  it("carries the composite (id, occurred_at) PK — the partition key must join the PK", async () => {
    const result = await t.db.execute(sql`
      SELECT a.attname AS column_name
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE c.relname = ${table} AND i.indisprimary
      ORDER BY k.ord
    `);
    expect(result.rows.map((r) => (r as { column_name: string }).column_name)).toEqual([
      "id",
      "occurred_at",
    ]);
  });

  it("keeps the read indexes ON THE PARENT under their original names", async () => {
    for (const [indexName, columns] of Object.entries(indexes)) {
      const result = await t.db.execute(sql`
        SELECT parent.relname AS table_name, a.attname AS column_name
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_class parent ON parent.oid = i.indrelid
        JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
        WHERE c.relname = ${indexName}
        ORDER BY k.ord
      `);
      expect(
        result.rows.map((r) => (r as { table_name: string }).table_name),
        indexName,
      ).toEqual(columns.map(() => table));
      expect(
        result.rows.map((r) => (r as { column_name: string }).column_name),
        indexName,
      ).toEqual(columns);
    }
  });

  it("clones every parent read index onto every child partition (monthly + DEFAULT) — an index declared on the parent is the only one the children ever get", async () => {
    const partitions = await t.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_inherits
      WHERE inhparent = ${`public.${table}`}::regclass
    `);
    // Current month through +2 and DEFAULT at the least (the schema test above).
    expect(first(partitions.rows).n).toBeGreaterThanOrEqual(4);
    for (const indexName of Object.keys(indexes)) {
      const clones = await t.db.execute(sql`
        SELECT count(*)::int AS n FROM pg_inherits
        WHERE inhparent = ${`public.${indexName}`}::regclass
      `);
      expect(first(clones.rows), indexName).toEqual(first(partitions.rows));
    }
  });
});

describe("impressions partition routing and write availability", () => {
  it("routes a written row to its occurred_at month's partition, read back via the parent", async () => {
    const occurredAt = new Date();
    const [written] = await recordImpressions(t.db, { organizationId }, [row({ occurredAt })]);
    const located = await t.db.execute(sql`
      SELECT tableoid::regclass::text AS partition_name FROM impressions
      WHERE id = ${written?.id}
    `);
    expect(first(located.rows)).toEqual({
      partition_name: monthPartition("impressions", occurredAt),
    });
    const viaParent = await t.db.select().from(impressions);
    expect(viaParent).toHaveLength(1);
    expect(viaParent[0]?.id).toBe(written?.id);
  });

  it("lands an out-of-range occurred_at in the DEFAULT partition instead of failing (exposure-or-fail)", async () => {
    // Far past AND far future — both sides of the pre-created range.
    const past = new Date(Date.UTC(1999, 0, 15));
    const future = new Date(Date.UTC(2999, 5, 15));
    const written = await recordImpressions(t.db, { organizationId }, [
      row({ occurredAt: past }),
      row({ occurredAt: future, rank: 1 }),
    ]);
    expect(written).toHaveLength(2);
    const located = await t.db.execute(sql`
      SELECT tableoid::regclass::text AS partition_name, count(*)::int AS n
      FROM impressions GROUP BY 1
    `);
    expect(located.rows).toEqual([{ partition_name: "impressions_default", n: 2 }]);
    const viaParent = await t.db.select().from(impressions);
    expect(viaParent).toHaveLength(2);
  });
});

describe("candidacy_transitions partition routing and write availability", () => {
  /**
   * Seed one applied candidacy through the real core (`openCandidacyForTest` — the
   * apply itself writes no transition; history rows come from
   * `transitionCandidacy`, the table's one writer).
   */
  async function seedCandidacy(name: string): Promise<string> {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
        })
        .returning(),
    );
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organizationId,
          title: `Role for ${name}`,
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: `Role for ${name}`,
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: job.id,
    });
    return candidacy.id;
  }

  it("routes the transitionCandidacy history row to its occurred_at month's partition, read back via the parent", async () => {
    const candidacyId = await seedCandidacy("Routing Person");
    const occurredAt = new Date();
    const result = await transitionCandidacy(t.db, staffRecordViewer({ organizationId }), {
      candidacyId,
      to: "screening_passed",
      occurredAt,
    });
    const located = await t.db.execute(sql`
      SELECT tableoid::regclass::text AS partition_name FROM candidacy_transitions
      WHERE id = ${result.transition.id}
    `);
    expect(first(located.rows)).toEqual({
      partition_name: monthPartition("candidacy_transitions", occurredAt),
    });
    const viaParent = await t.db.select().from(candidacyTransitions);
    expect(viaParent).toHaveLength(1);
    expect(viaParent[0]?.id).toBe(result.transition.id);
    expect(viaParent[0]?.toState).toBe("screening_passed");
  });

  it("lands an out-of-range occurred_at in the DEFAULT partition instead of failing the transition", async () => {
    // Far past AND far future — both sides of the pre-created range; a
    // missing partition must never fail the transition itself.
    const pastCandidacy = await seedCandidacy("Past Person");
    const futureCandidacy = await seedCandidacy("Future Person");
    await transitionCandidacy(t.db, staffRecordViewer({ organizationId }), {
      candidacyId: pastCandidacy,
      to: "screening_passed",
      occurredAt: new Date(Date.UTC(1999, 0, 15)),
    });
    await transitionCandidacy(t.db, staffRecordViewer({ organizationId }), {
      candidacyId: futureCandidacy,
      to: "screening_passed",
      occurredAt: new Date(Date.UTC(2999, 5, 15)),
    });
    const located = await t.db.execute(sql`
      SELECT tableoid::regclass::text AS partition_name, count(*)::int AS n
      FROM candidacy_transitions GROUP BY 1
    `);
    expect(located.rows).toEqual([{ partition_name: "candidacy_transitions_default", n: 2 }]);
    const viaParent = await t.db.select().from(candidacyTransitions);
    expect(viaParent).toHaveLength(2);
  });
});

describe("notification_deliveries partition routing, write availability, and dedupe", () => {
  /** A same-organization person-subject event through the real writer. */
  function event(overrides: Partial<NotificationEvent> = {}): NotificationEvent {
    return {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "staff",
      kind: "new_candidate",
      organizationId: organizationId,
      recipientToken: crypto.randomUUID(),
      subject: { kind: "person", ref: crypto.randomUUID(), ownerOrganizationId: organizationId },
      occurredAt: new Date(),
      ...overrides,
    };
  }

  it("routes a published delivery to its occurred_at month's partition, read back via the parent", async () => {
    const occurredAt = new Date();
    const result = await publishNotification(t.db, event({ occurredAt }));
    expect(result.status).toBe("published");
    const located = await t.db.execute(sql`
      SELECT tableoid::regclass::text AS partition_name FROM notification_deliveries
    `);
    expect(first(located.rows)).toEqual({
      partition_name: monthPartition("notification_deliveries", occurredAt),
    });
    const viaParent = await t.db.select().from(notificationDeliveries);
    expect(viaParent).toHaveLength(1);
    expect(viaParent[0]?.kind).toBe("new_candidate");
  });

  it("lands an out-of-range occurred_at in the DEFAULT partition instead of failing the publish", async () => {
    // Far past AND far future — both sides of the pre-created range; a
    // missing partition must never fail the publish itself.
    const past = await publishNotification(
      t.db,
      event({ occurredAt: new Date(Date.UTC(1999, 0, 15)) }),
    );
    const future = await publishNotification(
      t.db,
      event({ occurredAt: new Date(Date.UTC(2999, 5, 15)) }),
    );
    expect(past.status).toBe("published");
    expect(future.status).toBe("published");
    const located = await t.db.execute(sql`
      SELECT tableoid::regclass::text AS partition_name, count(*)::int AS n
      FROM notification_deliveries GROUP BY 1
    `);
    expect(located.rows).toEqual([{ partition_name: "notification_deliveries_default", n: 2 }]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(2);
  });

  it("dedupe stays time-independent: the same key re-published into a DIFFERENT month deduplicates (fast path)", async () => {
    const recipientToken = crypto.randomUUID();
    const subject = {
      kind: "person" as const,
      ref: crypto.randomUUID(),
      ownerOrganizationId: organizationId,
    };
    const dedupeKey = "cross-month:1";
    const firstMonth = await publishNotification(
      t.db,
      event({ recipientToken, subject, dedupeKey, occurredAt: new Date(Date.UTC(2026, 0, 15)) }),
    );
    expect(firstMonth.status).toBe("published");
    // Same key, an occurred_at in a DIFFERENT calendar month: a month-scoped
    // dedupe (the rejected parent-UNIQUE design) would deliver again.
    const nextMonth = await publishNotification(
      t.db,
      event({ recipientToken, subject, dedupeKey, occurredAt: new Date(Date.UTC(2026, 1, 15)) }),
    );
    expect(nextMonth.status).toBe("deduplicated");
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
    expect(await t.db.select().from(notificationDedupe)).toHaveLength(1);
  });

  it("the notification_dedupe PK itself rejects a month-different duplicate (the lock, bypassing the fast path)", async () => {
    // Simulates the losing side of a publish race directly against the
    // ledger: the composite PK carries no time column, so the same
    // (recipient, kind, channel, key) conflicts regardless of when.
    const lock = {
      recipientToken: crypto.randomUUID(),
      kind: "new_candidate" as const,
      channel: "in_app" as const,
      dedupeKey: "direct:1",
    };
    await t.db.insert(notificationDedupe).values(lock);
    await expect(t.db.insert(notificationDedupe).values(lock)).rejects.toThrow(
      /notification_dedupe/,
    );
    const survived = await t.db
      .insert(notificationDedupe)
      .values(lock)
      .onConflictDoNothing()
      .returning();
    expect(survived).toHaveLength(0);
  });
});

describe.each(PARTITIONED_PARENTS)("$table child partitions", ({ table }) => {
  it("the append-only trigger is cloned onto every child partition", async () => {
    const result = await t.db.execute(sql`
        SELECT count(*)::int AS without_trigger
        FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = ${`public.${table}`}::regclass
          AND NOT EXISTS (
            SELECT 1 FROM pg_trigger tg
            WHERE tg.tgrelid = c.oid AND tg.tgname = ${`${table}_forbid_mutation`}
          )
      `);
    expect(first(result.rows)).toEqual({ without_trigger: 0 });
  });
});
