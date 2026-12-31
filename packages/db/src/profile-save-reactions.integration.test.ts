import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_FIT_PERSON_REJUDGE_TASK,
  jobFitPersonRejudgeJobKey,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createCandidateProfile,
  saveCandidateProfile,
  saveCandidateProfileSections,
} from "./candidate-profile";
import { organizations, persons, profileVersions } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

const resume = (overrides: Partial<CandidateProfile> = {}): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", label: "Backend Engineer" },
  work: [{ name: "ACME Ltd.", position: "Senior Engineer", provenance: "provided" }],
  skills: [{ name: "TypeScript", provenance: "provided" }],
  education: [
    { institution: "University of Tokyo", area: "Computer science", provenance: "provided" },
  ],
  mobility: "actively_looking",
  ...overrides,
});

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  await t.db.insert(organizations).values({ name: "Acme Ltd." });
});

/** Pending per-person re-judgment rows for one person, straight off the queue. */
async function pendingRejudgeRows(personId: string): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT tasks.identifier AS task, j.payload, j.key, j.max_attempts, j.priority
        FROM graphile_worker._private_jobs j
        JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
        WHERE tasks.identifier = ${JOB_FIT_PERSON_REJUDGE_TASK}
          AND j.payload->>'personId' = ${personId}`,
  );
  return result.rows;
}

/** All queued task identifiers for one person, insertion-ordered. */
async function queuedTasks(personId: string): Promise<string[]> {
  const result = await t.db.execute(
    sql`SELECT tasks.identifier AS task
        FROM graphile_worker._private_jobs j
        JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
        WHERE j.payload->>'personId' = ${personId}
        ORDER BY j.id`,
  );
  return (result.rows as Array<{ task: string }>).map((row) => row.task);
}

const clearQueue = () => t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

describe("a save that changes what the fit report reads asks for the re-judgment (AC1, AC2)", () => {
  it("AC1: adding a work entry enqueues ONE keyed, ids-only row on the reaction band, beside the two standing enqueues", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await clearQueue();

    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({
        work: [
          { name: "Current Employer Ltd.", position: "Staff Engineer", provenance: "provided" },
          { name: "ACME Ltd.", position: "Senior Engineer", provenance: "provided" },
        ],
      }),
      expectedVersion: 1,
    });

    expect(await pendingRejudgeRows(personId)).toEqual([
      {
        task: JOB_FIT_PERSON_REJUDGE_TASK,
        payload: { personId },
        key: jobFitPersonRejudgeJobKey(personId),
        max_attempts: 3,
        priority: -10,
      },
    ]);
    expect(await queuedTasks(personId)).toEqual([
      "rag:reindex_person",
      "agent:person_cycle",
      JOB_FIT_PERSON_REJUDGE_TASK,
    ]);
  });

  const MATERIAL_CHANGES: ReadonlyArray<readonly [string, Partial<CandidateProfile>]> = [
    ["the headline", { basics: { name: "Hana Smith", label: "SRE" } }],
    [
      "the work history",
      { work: [{ name: "ACME Ltd.", position: "Principal Engineer", provenance: "provided" }] },
    ],
    [
      "a skill NAME",
      {
        skills: [
          { name: "TypeScript", provenance: "provided" },
          { name: "Go", provenance: "provided" },
        ],
      },
    ],
    [
      "the education",
      {
        education: [
          { institution: "Kyoto University", area: "Informatics", provenance: "provided" },
        ],
      },
    ],
    // The report displays the chosen tier, so changing only the tier affects the report.
    [
      "only a skill's proficiency",
      {
        skills: [
          { name: "TypeScript", proficiency: { scale: "mw7", level: 5 }, provenance: "provided" },
        ],
      },
    ],
  ];
  for (const [what, overrides] of MATERIAL_CHANGES) {
    it(`AC2: a save that changes ${what} enqueues it`, async () => {
      const { personId } = await createCandidateProfile(t.db, { resume: resume() });
      await clearQueue();
      await saveCandidateProfile(t.db, {
        personId,
        resume: resume(overrides),
        expectedVersion: 1,
      });
      expect(await pendingRejudgeRows(personId)).toHaveLength(1);
    });
  }

  const NON_MATERIAL_CHANGES: ReadonlyArray<readonly [string, Partial<CandidateProfile>]> = [
    ["only the name", { basics: { name: "Hana Yamada", label: "Backend Engineer" } }],
    [
      "only the desired conditions",
      {
        desiredLocations: ["JP-13"],
        desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
      },
    ],
    ["only the intent", { mobility: "open_to_move" }],
  ];
  for (const [what, overrides] of NON_MATERIAL_CHANGES) {
    it(`AC2: a save that changes ${what} does NOT enqueue it — and still reindexes and wakes the cycle`, async () => {
      const { personId } = await createCandidateProfile(t.db, { resume: resume() });
      await clearQueue();
      await saveCandidateProfile(t.db, {
        personId,
        resume: resume(overrides),
        expectedVersion: 1,
      });
      expect(await pendingRejudgeRows(personId)).toEqual([]);
      expect(await queuedTasks(personId)).toEqual(["rag:reindex_person", "agent:person_cycle"]);
    });
  }

  it("AC2: creating a profile never enqueues it — a new person has no pairs", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    expect(await pendingRejudgeRows(personId)).toEqual([]);
    expect(await queuedTasks(personId)).toEqual(["rag:reindex_person"]);
  });

  it("AC2: two material saves before the worker runs fold into ONE pending row", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ basics: { name: "Hana Smith", label: "SRE" } }),
      expectedVersion: 1,
    });
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ basics: { name: "Hana Smith", label: "Staff SRE" } }),
      expectedVersion: 2,
    });
    expect(await pendingRejudgeRows(personId)).toHaveLength(1);
  });

  it("AC2: the section-merge door is the same junction — a skills section that only adds a tier enqueues, and a same-tier re-save does not", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await clearQueue();
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: {
        skills: [
          { name: "TypeScript", proficiency: { scale: "mw7", level: 5 }, provenance: "provided" },
        ],
      },
      expectedVersion: 1,
    });
    expect(await pendingRejudgeRows(personId)).toHaveLength(1);

    await clearQueue();
    // The editor rounds mw7 5 and 6 to the same tier, so the material — and
    // the report — is unchanged: no rewrite is asked for.
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: {
        skills: [
          { name: "TypeScript", proficiency: { scale: "mw7", level: 6 }, provenance: "provided" },
        ],
      },
      expectedVersion: 2,
    });
    expect(await pendingRejudgeRows(personId)).toEqual([]);
  });
});

describe("the ask is part of the save (AC3)", () => {
  it("a save that conflicts on the version leaves no re-judgment row behind", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await clearQueue();
    await expect(
      saveCandidateProfile(t.db, {
        personId,
        resume: resume({ basics: { name: "Hana Smith", label: "SRE" } }),
        expectedVersion: 99,
      }),
    ).rejects.toThrow();
    expect(await pendingRejudgeRows(personId)).toEqual([]);
  });

  it("fail-closed: when the re-judgment cannot be enqueued, the material save persists nothing", async () => {
    // A throwaway database: the queue accepts every task EXCEPT the re-judgment, so the failure is
    // this enqueue's and not the two standing ones before it in the same transaction.
    const iso = await createTestDb();
    try {
      await iso.db.insert(organizations).values({ name: "iso organization" });
      const { personId } = await createCandidateProfile(iso.db, { resume: resume() });
      await iso.db.execute(sql`
        CREATE FUNCTION refuse_fit_person_rejudge() RETURNS trigger AS $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM graphile_worker._private_tasks tasks
            WHERE tasks.id = NEW.task_id AND tasks.identifier = ${sql.raw(`'${JOB_FIT_PERSON_REJUDGE_TASK}'`)}
          ) THEN
            RAISE EXCEPTION 'queue refuses the fit person re-judgment';
          END IF;
          RETURN NEW;
        END
        $$ LANGUAGE plpgsql`);
      await iso.db.execute(sql`
        CREATE TRIGGER refuse_fit_person_rejudge BEFORE INSERT ON graphile_worker._private_jobs
        FOR EACH ROW EXECUTE FUNCTION refuse_fit_person_rejudge()`);

      await expect(
        saveCandidateProfile(iso.db, {
          personId,
          resume: resume({ basics: { name: "Hana Smith", label: "SRE" } }),
          expectedVersion: 1,
        }),
      ).rejects.toThrow();

      // The whole save rolled back: still version 1, still the old headline, no new queue row.
      expect(await iso.db.select().from(profileVersions)).toHaveLength(1);
      const stored = first(await iso.db.select({ resume: persons.resume }).from(persons));
      expect((stored.resume as CandidateProfile).basics.label).toBe("Backend Engineer");
      // …while a save that does not ask for the re-judgment still goes through the same queue.
      await saveCandidateProfile(iso.db, {
        personId,
        resume: resume({ basics: { name: "Hana Yamada", label: "Backend Engineer" } }),
        expectedVersion: 1,
      });
      expect(await iso.db.select().from(profileVersions)).toHaveLength(2);
    } finally {
      await iso.drop();
    }
  });
});
