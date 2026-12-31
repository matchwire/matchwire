import { createHash } from "node:crypto";
import {
  FIT_EXPOSURE_SURFACES,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
  MATCHED_CANDIDATES_SURFACES,
  NOTIFICATION_EVENT_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ImpressionInput,
  recordImpressions,
  recordImpressionsCore,
  recordShownImpressions,
} from "./impressions";
import { publishNotification } from "./notifications";
import { impressions, jobs, notificationDeliveries, organizations } from "./schema";
import { withTransaction } from "./transaction";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * Real-database coverage of `recordImpressions`, the single writer of the
 * `impressions` capture table, plus the `recordImpressionsCore` transaction
 * core used by composite writers.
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

describe("recordImpressions", () => {
  async function seedJob(owner: string): Promise<string> {
    return first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: owner,
          title: "Founding Engineer",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding Engineer",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
  }

  it("stamps a job exposure with the JOB's organization, not the reader's", async () => {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const mine = await seedJob(organizationId);
    const theirs = await seedJob(otherOrganizationId);

    // One page spanning two employers — the candidate reading it belongs to
    // neither, so each row is filed under what was shown.
    await recordImpressions(t.db, { organizationId }, [
      row({ itemRef: mine, rank: 0 }),
      row({ itemRef: theirs, rank: 1 }),
    ]);

    const stored = await t.db.select().from(impressions);
    const byRef = new Map(
      stored.map((impression) => [impression.itemRef, impression.organizationId]),
    );
    expect(byRef.get(mine)).toBe(organizationId);
    expect(byRef.get(theirs)).toBe(otherOrganizationId);
  });

  it("a job that vanished before the write falls back to the reader's organization", async () => {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    // Shown from another employer's page, then deleted before the exposure
    // lands: `jobOwnersOf` resolves no owner for this `item_ref`.
    const vanished = await seedJob(otherOrganizationId);
    await t.db.delete(jobs).where(eq(jobs.id, vanished));

    await recordImpressions(t.db, { organizationId }, [row({ itemRef: vanished })]);

    const [stored] = await t.db.select().from(impressions);
    // Once the posting is gone, the original organization is the only available attribution.
    expect(stored?.organizationId).toBe(organizationId);
    expect(stored?.itemRef).toBe(vanished);
  });

  it("a PERSON exposure keeps the reader's organization — its viewer is always an employer", async () => {
    await recordImpressions(t.db, { organizationId }, [
      row({ itemKind: "person", itemRef: crypto.randomUUID() }),
    ]);
    const [stored] = await t.db.select().from(impressions);
    expect(stored?.organizationId).toBe(organizationId);
  });

  it("appends validated rows with the context organization and returns them", async () => {
    const written = await recordImpressions(t.db, { organizationId }, [row(), row({ rank: 1 })]);
    expect(written).toHaveLength(2);
    const stored = await t.db.select().from(impressions);
    expect(stored).toHaveLength(2);
    for (const impression of stored) {
      expect(impression.organizationId).toBe(organizationId);
      expect(impression.provenance).toBe("observed");
    }
  });

  it("rejects malformed rows (Zod) before any DB write — one bad row writes nothing", async () => {
    const bad = row({ rank: -1 });
    await expect(recordImpressions(t.db, { organizationId }, [row(), bad])).rejects.toThrow();
    expect(await t.db.select().from(impressions)).toHaveLength(0);

    const unknownKey = { ...row(), extra: true } as unknown as ImpressionInput;
    await expect(recordImpressions(t.db, { organizationId }, [unknownKey])).rejects.toThrow();
    const notAToken = row({ viewerToken: "not-a-uuid" });
    await expect(recordImpressions(t.db, { organizationId }, [notAToken])).rejects.toThrow();
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });

  it("writes nothing and returns [] for an empty batch", async () => {
    expect(await recordImpressions(t.db, { organizationId }, [])).toEqual([]);
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });
});

describe("recordShownImpressions shared shown-list log", () => {
  it('3 refs → setHash = sha256(join("\\n")), ranks 0,1,2, provenance observed, one shared occurredAt, no score', async () => {
    const viewerToken = crypto.randomUUID();
    const refs = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await recordShownImpressions(
      t.db,
      { organizationId },
      {
        viewerToken,
        itemKind: "person",
        surface: "web:candidate-browse",
        rankerVersion: "browse:profile-recency:1",
        refs,
      },
    );
    const stored = (await t.db.select().from(impressions)).sort((a, b) => a.rank - b.rank);
    expect(stored).toHaveLength(3);
    const expectedHash = createHash("sha256").update(refs.join("\n")).digest("hex");
    const sharedOccurredAt = first(stored).occurredAt.getTime();
    stored.forEach((impression, index) => {
      expect(impression.viewerToken).toBe(viewerToken);
      expect(impression.itemKind).toBe("person");
      expect(impression.itemRef).toBe(refs[index]);
      expect(impression.surface).toBe("web:candidate-browse");
      expect(impression.rank).toBe(index);
      expect(impression.setHash).toBe(expectedHash);
      expect(impression.rankerVersion).toBe("browse:profile-recency:1");
      expect(impression.provenance).toBe("observed");
      expect(impression.score).toBeNull();
      expect(impression.occurredAt.getTime()).toBe(sharedOccurredAt);
      expect(impression.organizationId).toBe(organizationId);
    });
  });

  it("refs: [] writes nothing and returns normally (no-op, no throw)", async () => {
    await recordShownImpressions(
      t.db,
      { organizationId },
      {
        viewerToken: crypto.randomUUID(),
        itemKind: "person",
        surface: "web:candidate-browse",
        rankerVersion: "browse:profile-recency:1",
        refs: [],
      },
    );
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });
});

describe("recordImpressionsCore transaction core", () => {
  it("composes with publishNotification in ONE withTransaction transaction — delivery and impression commit together", async () => {
    const viewerToken = crypto.randomUUID();
    const subjectToken = crypto.randomUUID();
    const setHash = "b".repeat(64);
    await withTransaction(t.db, async (tx) => {
      const result = await publishNotification(tx, {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "staff",
        kind: "new_candidate",
        organizationId: organizationId,
        recipientToken: viewerToken,
        subject: { kind: "person", ref: subjectToken, ownerOrganizationId: organizationId },
        occurredAt: new Date(),
      });
      expect(result.status).toBe("published");
      await recordImpressionsCore(tx, { organizationId }, [
        row({ viewerToken, itemKind: "person", itemRef: subjectToken, setHash }),
      ]);
    });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
    const stored = await t.db.select().from(impressions);
    expect(stored).toHaveLength(1);
    expect(first(stored).organizationId).toBe(organizationId);
    expect(first(stored).setHash).toBe(setHash);
  });

  it("a capture failure inside the transaction rolls the delivery back too — no stranded delivery", async () => {
    await expect(
      withTransaction(t.db, async (tx) => {
        const result = await publishNotification(tx, {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          addressedTo: "staff",
          kind: "new_candidate",
          organizationId: organizationId,
          recipientToken: crypto.randomUUID(),
          subject: {
            kind: "person",
            ref: crypto.randomUUID(),
            ownerOrganizationId: organizationId,
          },
          occurredAt: new Date(),
        });
        expect(result.status).toBe("published");
        await recordImpressionsCore(tx, { organizationId }, [row({ rank: -1 })]);
      }),
    ).rejects.toThrow();
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });
});

describe("enqueue fit reassessment events", () => {
  beforeEach(async () => {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  async function pendingRejudgeRows() {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}`,
    );
    return result.rows;
  }

  async function pendingRejudgeRowsInEnqueueOrder() {
    const result = await t.db.execute(
      sql`SELECT j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
          ORDER BY j.id`,
    );
    return result.rows.map((r) => r.key);
  }

  // One case per surface of the set, read off the set itself: a fourth
  // company face added to the queue contract is exercised here the day it
  // appears.
  it.each(FIT_EXPOSURE_SURFACES.map((surface) => [surface] as const))(
    "person exposures on %s with engine jobId enqueue one pending rejudge per job",
    async (surface) => {
      // The stamp is what forms the pair (`listRecentMatchExposurePairs`'s
      // WHERE) — the payload is ids only and the task re-reads at run time,
      // so no jobs row is needed for the enqueue itself.
      const jobId = crypto.randomUUID();

      await recordImpressions(t.db, { organizationId }, [
        row({ itemKind: "person", surface, context: { jobId }, rank: 0 }),
        row({ itemKind: "person", surface, context: { jobId }, rank: 1 }),
      ]);

      expect(await pendingRejudgeRows()).toEqual([
        {
          task: JOB_FIT_REJUDGE_TASK,
          payload: { organizationId, jobId },
          key: jobFitRejudgeJobKey(jobId),
        },
      ]);
    },
  );

  it("enqueues one rejudge per job in ascending ID order for simultaneous card impressions", async () => {
    // The home and the Decisions tab interleave several jobs' cards in one
    // draw. Handed over in DESCENDING order with a repeat, so an
    // insertion-ordered writer fails this.
    const jobIds = [
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    ];

    await recordImpressions(
      t.db,
      { organizationId },
      jobIds.map((jobId, rank) =>
        row({
          itemKind: "person",
          surface: MATCHED_CANDIDATES_SURFACES.decisions,
          context: { jobId },
          rank,
        }),
      ),
    );

    expect(await pendingRejudgeRowsInEnqueueOrder()).toEqual(
      [jobIds[1], jobIds[2], jobIds[0]].map((jobId) => jobFitRejudgeJobKey(jobId as string)),
    );
  });

  it("skips job rows, out-of-scope person surfaces and person rows without jobId", async () => {
    const anySurface = MATCHED_CANDIDATES_SURFACES.room;
    await recordImpressions(t.db, { organizationId }, [
      row(),
      row({
        itemKind: "person",
        surface: "web:talent-pool",
        context: { jobId: crypto.randomUUID() },
      }),
      row({
        itemKind: "person",
        surface: "decisions:match-round",
        context: { jobId: crypto.randomUUID() },
      }),
      row({ itemKind: "person", surface: anySurface }),
      row({ itemKind: "person", surface: anySurface, context: { jobId: "not-a-uuid" } }),
    ]);

    expect(await pendingRejudgeRows()).toHaveLength(0);
  });
});
