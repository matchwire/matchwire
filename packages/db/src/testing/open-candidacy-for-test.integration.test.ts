import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  consentRecords,
  interests,
  materialRequests,
  notificationDeliveries,
  organizations,
  persons,
} from "../schema";
import { createTestDb, first, openCandidacyForTest, seedJob, type TestDatabase } from "./harness";

// The seed that opens a selection record through the record's ONE opening
// core (`ensureCandidacyCore`): its contract is "requisitions and candidacies
// only" — a file of its own so the harness teardown suite stays the
// teardown suite.

describe("openCandidacyForTest", () => {
  async function seedPair(db: TestDatabase): Promise<{ personId: string; jobId: string }> {
    const organizationId = first(
      await db.insert(organizations).values({ name: "organization" }).returning(),
    ).id;
    const personId = first(
      await db
        .insert(persons)
        .values({ name: "Taro", resume: { schemaVersion: "2.0.0", basics: { name: "Taro" } } })
        .returning(),
    ).id;
    const jobId = await seedJob(db, organizationId, { publishedAt: new Date() });
    return { personId, jobId };
  }

  async function sideTableCounts(db: TestDatabase): Promise<Record<string, number>> {
    const count = async (table: typeof interests) =>
      (await db.select({ n: sql<number>`count(*)::int` }).from(table))[0]?.n ?? 0;
    return {
      interests: await count(interests),
      materialRequests: await count(materialRequests as unknown as typeof interests),
      consentRecords: await count(consentRecords as unknown as typeof interests),
      notificationDeliveries: await count(notificationDeliveries as unknown as typeof interests),
    };
  }

  it("writes requisitions and candidacies only — no interests, material asks, consent events or notifications — and reuses the standing record (AC1)", async () => {
    const testDb = await createTestDb();
    try {
      const { personId, jobId } = await seedPair(testDb.db);
      const before = await sideTableCounts(testDb.db);

      const opened = await openCandidacyForTest(testDb.db, { personId, jobId });
      expect(opened.opened).toBe(true);
      expect(opened.candidacy.state).toBe("applied");
      expect(opened.candidacy.personId).toBe(personId);
      expect(opened.requisition.jobId).toBe(jobId);
      expect(opened.requisition.state).toBe("open");
      expect(await sideTableCounts(testDb.db)).toEqual(before);

      const again = await openCandidacyForTest(testDb.db, { personId, jobId });
      expect(again.opened).toBe(false);
      expect(again.candidacy.id).toBe(opened.candidacy.id);
      expect(await sideTableCounts(testDb.db)).toEqual(before);
    } finally {
      await testDb.drop();
    }
  });
});
