import {
  CANDIDATE_PROFILE_VERSION,
  INTEREST_NOTE_MAX_LENGTH,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deletePerson } from "./delete-person";
import { getInterestNoteDraft, setInterestNoteDraft } from "./interest-note-drafts";
import {
  interestNoteDrafts,
  jobs,
  matchCards,
  organizations,
  type Person,
  persons,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let candidate: Person;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Sample Ltd." }).returning(),
  ).id;
  candidate = await seedPerson("Candidate");
});

async function seedPerson(name: string): Promise<Person> {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

async function seedJob(publishedAt: Date | null = new Date()): Promise<string> {
  const title = "Founding Engineer";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt,
      })
      .returning(),
  ).id;
}

const rowCount = async (): Promise<number> =>
  (await t.db.select({ id: interestNoteDrafts.id }).from(interestNoteDrafts)).length;

describe("setInterestNoteDraft / getInterestNoteDraft", () => {
  it("upserts ONE row per (person, job) and reads it back trimmed with its instant", async () => {
    const jobId = await seedJob();
    const first_ = new Date("2026-09-01T01:00:00Z");
    expect(
      await setInterestNoteDraft(t.db, {
        personId: candidate.id,
        jobId,
        body: "  Your job interests me.  ",
        now: first_,
      }),
    ).toBe(true);
    expect(await getInterestNoteDraft(t.db, { personId: candidate.id, jobId })).toEqual({
      body: "Your job interests me.",
      generatedAt: first_,
    });
    const second = new Date("2026-09-01T02:00:00Z");
    await setInterestNoteDraft(t.db, {
      personId: candidate.id,
      jobId,
      body: "Rewritten note.",
      now: second,
    });
    expect(await rowCount()).toBe(1);
    expect(await getInterestNoteDraft(t.db, { personId: candidate.id, jobId })).toEqual({
      body: "Rewritten note.",
      generatedAt: second,
    });
  });

  it("refuses an empty, a blank and an over-length body before touching the database", async () => {
    const jobId = await seedJob();
    for (const body of ["", "   \n ", "a".repeat(INTEREST_NOTE_MAX_LENGTH + 1)]) {
      await expect(
        setInterestNoteDraft(t.db, { personId: candidate.id, jobId, body }),
      ).rejects.toBeInstanceOf(RangeError);
    }
    expect(await rowCount()).toBe(0);
    // The ceiling itself is sendable, so it is storable.
    expect(
      await setInterestNoteDraft(t.db, {
        personId: candidate.id,
        jobId,
        body: "€".repeat(INTEREST_NOTE_MAX_LENGTH),
      }),
    ).toBe(true);
  });

  it("pins the table's own ceiling to INTEREST_NOTE_MAX_LENGTH", async () => {
    const jobId = await seedJob();
    await expect(
      t.db.insert(interestNoteDrafts).values({
        personId: candidate.id,
        jobId,
        body: "a".repeat(INTEREST_NOTE_MAX_LENGTH + 1),
        generatedAt: new Date(),
      }),
    ).rejects.toThrow();
    await expect(
      t.db
        .insert(interestNoteDrafts)
        .values({ personId: candidate.id, jobId, body: "", generatedAt: new Date() }),
    ).rejects.toThrow();
  });

  it("writes nothing for an unpublished job, a missing job and a garbage id", async () => {
    const unpublished = await seedJob(null);
    for (const jobId of [unpublished, crypto.randomUUID(), "not-a-uuid"]) {
      expect(
        await setInterestNoteDraft(t.db, { personId: candidate.id, jobId, body: "Short note" }),
      ).toBe(false);
    }
    expect(await rowCount()).toBe(0);
  });

  it("reads null for a pair with no draft, somebody else's row and garbage ids", async () => {
    const jobId = await seedJob();
    const other = await seedPerson("Other");
    await setInterestNoteDraft(t.db, { personId: candidate.id, jobId, body: "My note" });
    expect(await getInterestNoteDraft(t.db, { personId: other.id, jobId })).toBeNull();
    expect(
      await getInterestNoteDraft(t.db, { personId: candidate.id, jobId: crypto.randomUUID() }),
    ).toBeNull();
    expect(await getInterestNoteDraft(t.db, { personId: candidate.id, jobId: "x" })).toBeNull();
    expect(await getInterestNoteDraft(t.db, { personId: "x", jobId })).toBeNull();
  });

  it("never makes a match card", async () => {
    const jobId = await seedJob();
    await setInterestNoteDraft(t.db, { personId: candidate.id, jobId, body: "Short note" });
    expect(await t.db.select({ id: matchCards.id }).from(matchCards)).toEqual([]);
  });

  it("dies with its owner and with its job, and with nothing else", async () => {
    const jobId = await seedJob();
    const keptJobId = await seedJob();
    const other = await seedPerson("Other");
    await setInterestNoteDraft(t.db, { personId: candidate.id, jobId, body: "Short note" });
    await setInterestNoteDraft(t.db, {
      personId: candidate.id,
      jobId: keptJobId,
      body: "Short note",
    });
    await setInterestNoteDraft(t.db, {
      personId: other.id,
      jobId: keptJobId,
      body: "Someone else's note",
    });
    await t.db.delete(jobs).where(eq(jobs.id, jobId));
    expect(await getInterestNoteDraft(t.db, { personId: candidate.id, jobId })).toBeNull();
    expect(await rowCount()).toBe(2);
    await deletePerson(t.db, candidate.id);
    expect(
      await t.db.select({ personId: interestNoteDrafts.personId }).from(interestNoteDrafts),
    ).toEqual([{ personId: other.id }]);
  });
});
