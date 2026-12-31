import {
  assessJobAgainstFrame,
  type CandidateJobAssessmentPayload,
  type CandidateProfile,
  frameFromProfile,
  JOB_POSTING_VERSION,
  type JobFrameAssessment,
  type JobPosting,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getCandidateJobAssessment,
  listCandidateJobAssessmentsForPerson,
  listFactSourceAssessmentPairsForPerson,
  upsertCandidateJobAssessment,
} from "./candidate-job-assessments";
import { listPublishedJobsInFrame } from "./job-frame";
import { staffRecordViewer } from "./person-record-visibility";
import { isUniqueViolation } from "./pg-errors";
import { candidateJobAssessments, jobs, organizations, type Person, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

const OCCUPATION = "00000000-0000-4000-8000-00000000804a";
const GENERATED_AT = new Date("2026-07-26T02:00:00Z");
/** The one-row-per-pair constraint added by migration 0093. */
const PAIR_UNIQUE = "candidate_job_assessments_pair_unique";

let t: TestDb;
let organizationId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
});

const DESIRES = {
  desiredOccupations: [{ id: OCCUPATION, name: "Engineer" }],
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" as const }],
  desiredOfficeFrequency: { min: "remote_only" as const, max: "office_1_2_days" as const },
};

const RESUME = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Candidate", summary: "Seven years in payments." },
  mobility: "actively_looking",
  ...DESIRES,
} as unknown as CandidateProfile;

async function seedPerson(): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Candidate",
        resume: RESUME,
        onboardedAt: new Date("2026-07-01T00:00:00Z"),
      })
      .returning(),
  );
}

async function seedJob(
  overrides: Partial<JobPosting>,
  title = "Founding Engineer",
): Promise<{ id: string; posting: JobPosting }> {
  const posting = {
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: "Build the marketplace.",
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  } as JobPosting;
  const id = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting,
        publishedAt: new Date("2026-07-10T00:00:00Z"),
      })
      .returning(),
  ).id;
  return { id, posting };
}

const IN_FRAME: Partial<JobPosting> = {
  occupations: [{ id: OCCUPATION, name: "Engineer" }],
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 8_000_000, unit: "YEAR" },
  remote: "hybrid",
} as Partial<JobPosting>;

const payload: CandidateJobAssessmentPayload = { gaps: ["skills"] };

describe("the frame query agrees with the live comparison", () => {
  it("admits only jobs without an outside axis", async () => {
    const frame = frameFromProfile(RESUME);
    // One in-frame job plus three, each outside on one axis: location, salary, work style.
    await seedJob(IN_FRAME, "In frame A");
    await seedJob({ ...IN_FRAME, jobLocation: "JP-27" }, "Wrong prefecture");
    await seedJob(
      {
        ...IN_FRAME,
        baseSalary: { currency: "JPY", min: 3_000_000, max: 4_000_000, unit: "YEAR" },
      },
      "Below the floor",
    );
    await seedJob({ ...IN_FRAME, remote: "none" }, "Office daily");

    const page = await listPublishedJobsInFrame(t.db, { frame, limit: 100 });
    expect(page.rows.length).toBeGreaterThan(0);

    for (const row of page.rows) {
      const posting = first(await t.db.select().from(jobs).where(eq(jobs.id, row.jobId)))
        .posting as JobPosting;
      const verdicts = assessJobAgainstFrame(posting, frame);
      expect(Object.values(verdicts), row.jobId).not.toContain("outside");
    }
  });
});

describe("one row per pair (AC6, R1)", () => {
  it("a second upsert of the same pair updates the row instead of adding one", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);

    const created = await upsertCandidateJobAssessment(t.db, context(), {
      personId: person.id,
      jobId,
      payload,
      inputDigest: "digest-a",
      generatedAt: GENERATED_AT,
    });
    const rebuilt = await upsertCandidateJobAssessment(t.db, context(), {
      personId: person.id,
      jobId,
      payload: { gaps: [] },
      inputDigest: "digest-b",
      generatedAt: new Date("2026-07-27T02:00:00Z"),
    });

    expect(rebuilt.id).toBe(created.id);
    expect(rebuilt.inputDigest).toBe("digest-b");
    expect(rebuilt.payload.gaps).toEqual([]);
    expect(await t.db.select().from(candidateJobAssessments)).toHaveLength(1);
  });

  it("the UNIQUE refuses a duplicate pair inserted directly — the truth is the constraint", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    const row = {
      organizationId,
      jobId,
      personId: person.id,
      payload,
      inputDigest: "digest-a",
      generatedAt: GENERATED_AT,
    };
    await t.db.insert(candidateJobAssessments).values(row);
    const replay = await t.db
      .insert(candidateJobAssessments)
      .values({ ...row, inputDigest: "digest-b" })
      .catch((error: unknown) => error);
    expect(isUniqueViolation(replay, PAIR_UNIQUE)).toBe(true);
    expect(await t.db.select().from(candidateJobAssessments)).toHaveLength(1);
  });

  it("a payload that drifted from the contract is refused before any write", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    await expect(
      upsertCandidateJobAssessment(t.db, context(), {
        personId: person.id,
        jobId,
        // biome-ignore lint/suspicious/noExplicitAny: deliberately drifted payload
        payload: { gaps: ["portfolio"] } as any,
        inputDigest: "digest-a",
      }),
    ).rejects.toThrow();
    expect(await t.db.select().from(candidateJobAssessments)).toHaveLength(0);
  });
});

describe("stored rows carrying retired keys read; the write face refuses them", () => {
  const VERDICTS: JobFrameAssessment = {
    occupation: "match",
    location: "inside",
    salary: "inside",
    workstyle: "inside",
  };
  // Bypass current validation to reproduce an older row with drafts.
  const insertStoredRow = async (personId: string, jobId: string, payload: unknown) => {
    await t.db.insert(candidateJobAssessments).values({
      organizationId,
      jobId,
      personId,
      payload,
      inputDigest: "digest-stored",
      generatedAt: GENERATED_AT,
    });
  };

  it("a row with observations, a string application text and a reply draft reads through both readers, with those keys dropped and every other value intact", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    const observation = {
      text: "A payment infrastructure job.",
      sourceKind: "posting",
      sourceRef: "posting:excerpt",
    };
    await insertStoredRow(person.id, jobId, {
      ...payload,
      verdicts: VERDICTS,
      // The second source kind is the retired chat arm's.
      claims: [observation, { ...observation, sourceKind: "conversation_message" }],
      applicationDraft: "I would like to apply.",
      replyDraft: "Thank you for reaching out.",
    });

    const got = await getCandidateJobAssessment(t.db, { personId: person.id, jobId });
    expect(got).not.toBeNull();
    expect(Object.keys(got?.payload ?? {}).sort()).toEqual(["gaps"]);
    expect(got?.payload).toEqual(payload);

    const listed = await listCandidateJobAssessmentsForPerson(
      t.db,
      staffRecordViewer({ organizationId }),
      { personId: person.id },
    );
    expect(listed).toHaveLength(1);
    expect(Object.keys(listed[0]?.payload ?? {}).sort()).toEqual(["gaps"]);
    expect(listed[0]?.payload).toEqual(payload);
  });

  it("reads an assessment without comparisons through both readers", async () => {
    const { id: personId } = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    const payload = { gaps: ["skills"], unanswered: [] };
    await insertStoredRow(personId, jobId, payload);
    const got = await getCandidateJobAssessment(t.db, { personId, jobId });
    const listed = await listCandidateJobAssessmentsForPerson(
      t.db,
      staffRecordViewer({ organizationId }),
      { personId },
    );
    expect(got?.payload).toStrictEqual(payload);
    expect(listed.map((entry) => entry.payload)).toStrictEqual([payload]);
  });

  it("the tolerance is for unknown keys only — a stored row with an unknown gap still fails the read (A3)", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    await insertStoredRow(person.id, jobId, {
      gaps: ["portfolio"],
      applicationDraft: null,
    });

    await expect(getCandidateJobAssessment(t.db, { personId: person.id, jobId })).rejects.toThrow();
  });

  it("the write face refuses a payload that still carries a retired key, and writes nothing (A4)", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    for (const retired of [{ applicationDraft: null }, { claims: [] }, { verdicts: VERDICTS }]) {
      const stale = {
        ...payload,
        ...retired,
      } as unknown as CandidateJobAssessmentPayload;

      await expect(
        upsertCandidateJobAssessment(t.db, context(), {
          personId: person.id,
          jobId,
          payload: stale,
          inputDigest: "digest-stale",
        }),
        Object.keys(retired).join(),
      ).rejects.toThrow(/Unrecognized key/);
    }
    expect(await t.db.select().from(candidateJobAssessments)).toHaveLength(0);
  });
});

describe("the read seam", () => {
  it("returns null for a pair with no assessment; the person's own read is pair-keyed", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    expect(await getCandidateJobAssessment(t.db, { personId: person.id, jobId })).toBeNull();

    await upsertCandidateJobAssessment(t.db, context(), {
      personId: person.id,
      jobId,
      payload,
      inputDigest: "digest-a",
    });

    // The person's own assessment is keyed on (person, job) alone — the job
    // already fixes the employer, so the candidate reads it whichever company
    // owns the posting.
    expect(await getCandidateJobAssessment(t.db, { personId: person.id, jobId })).toMatchObject({
      personId: person.id,
      jobId,
    });
    // The org-scoped LIST stays the engine's own scan and keeps its narrowing.
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Separate Company" }).returning(),
    ).id;
    expect(
      await listCandidateJobAssessmentsForPerson(
        t.db,
        staffRecordViewer({ organizationId: otherOrg }),
        { personId: person.id },
      ),
    ).toEqual([]);
  });

  it("resolves the pair through the JOB's organization when two legal rows exist", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    // The pair unique is (organization, job, person), so a second organization writing the SAME pair
    // lands a second row rather than colliding. Only the single writer's loop shape keeps this out of
    // production — the constraint permits it, so the read must not depend on which row comes back first.
    //
    // The STRANGER is written FIRST on purpose: without the correlation, an unordered `LIMIT 1` returns
    // rows in physical order, so the wrong row wins and this test fails. Seed it second and the test
    // passes on the un-correlated read too — i.e. proves nothing.
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Separate Company" }).returning(),
    ).id;
    await upsertCandidateJobAssessment(
      t.db,
      { organizationId: otherOrg },
      {
        personId: person.id,
        jobId,
        payload,
        inputDigest: "digest-of-a-stranger",
      },
    );
    await upsertCandidateJobAssessment(t.db, context(), {
      personId: person.id,
      jobId,
      payload,
      inputDigest: "digest-of-the-job's-own-employer",
    });
    expect(
      await t.db
        .select()
        .from(candidateJobAssessments)
        .where(eq(candidateJobAssessments.jobId, jobId)),
    ).toHaveLength(2);

    // The job fixes the employer, so the job's own row is the answer — deterministically, with no
    // ORDER BY to depend on.
    expect(await getCandidateJobAssessment(t.db, { personId: person.id, jobId })).toMatchObject({
      inputDigest: "digest-of-the-job's-own-employer",
    });
  });

  it("reads null for a row stamped with an organization that does not own the job", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Separate Company" }).returning(),
    ).id;
    await upsertCandidateJobAssessment(
      t.db,
      { organizationId: otherOrg },
      {
        personId: person.id,
        jobId,
        payload,
        inputDigest: "digest-of-a-stranger",
      },
    );

    // Such a row can only come from a writer that ignored the job's employer; the seat treats it the
    // same as never-assessed rather than showing one company's assessment on another company's job.
    expect(await getCandidateJobAssessment(t.db, { personId: person.id, jobId })).toBeNull();
  });

  it("lists a person's assessments newest generation first", async () => {
    const person = await seedPerson();
    const older = await seedJob(IN_FRAME, "Older");
    const newer = await seedJob(IN_FRAME, "Newer");
    await upsertCandidateJobAssessment(t.db, context(), {
      personId: person.id,
      jobId: older.id,
      payload,
      inputDigest: "digest-older",
      generatedAt: new Date("2026-07-20T02:00:00Z"),
    });
    await upsertCandidateJobAssessment(t.db, context(), {
      personId: person.id,
      jobId: newer.id,
      payload,
      inputDigest: "digest-newer",
      generatedAt: new Date("2026-07-25T02:00:00Z"),
    });

    const rows = await listCandidateJobAssessmentsForPerson(t.db, staffRecordViewer(context()), {
      personId: person.id,
    });
    expect(rows.map((row) => row.jobId)).toEqual([newer.id, older.id]);
  });
});

describe("the pairs a fill-in suggestion can come from", () => {
  const PROFICIENCY_FACT = {
    kind: "requirement" as const,
    axis: "skill_proficiency" as const,
    name: "Go",
    sectionId: "proficiency" as const,
  };

  async function assessed(
    person: Person,
    title: string,
    generatedAt: string,
    shape: { gaps?: ("skills" | "salary_desire" | "languages")[]; unanswered?: unknown[] },
    orgId = organizationId,
  ): Promise<string> {
    const id = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: orgId,
          title,
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title,
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
            ...IN_FRAME,
          } as JobPosting,
          publishedAt: new Date("2026-07-10T00:00:00Z"),
        })
        .returning(),
    ).id;
    await upsertCandidateJobAssessment(
      t.db,
      { organizationId: orgId },
      {
        personId: person.id,
        jobId: id,
        payload: {
          gaps: shape.gaps ?? [],
        },
        inputDigest: `digest-${title}`,
        generatedAt: new Date(generatedAt),
      },
    );
    if (shape.unanswered !== undefined) {
      // Past the writer, which drops a record of a retired kind: a stored row can still hold one.
      await t.db
        .update(candidateJobAssessments)
        .set({
          payload: sql`jsonb_set(${candidateJobAssessments.payload}, '{unanswered}', ${JSON.stringify(shape.unanswered)}::jsonb)`,
        })
        .where(eq(candidateJobAssessments.jobId, id));
    }
    return id;
  }

  it("returns rows with an unanswered record or a served empty slot, longest-waiting first, across organizations — and nothing else", async () => {
    const person = await seedPerson();
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Separate Company" }).returning(),
    ).id;
    const newestAsk = await assessed(person, "newest-ask", "2026-07-25T02:00:00Z", {
      unanswered: [PROFICIENCY_FACT],
    });
    const oldestGap = await assessed(
      person,
      "oldest-gap",
      "2026-07-20T02:00:00Z",
      { gaps: ["salary_desire"] },
      otherOrg,
    );
    const middleGap = await assessed(person, "middle-gap", "2026-07-22T02:00:00Z", {
      gaps: ["skills"],
    });
    await assessed(person, "plain", "2026-07-01T02:00:00Z", {});
    await assessed(person, "empty-list", "2026-07-02T02:00:00Z", { unanswered: [] });
    await assessed(person, "unserved-gap", "2026-07-03T02:00:00Z", { gaps: ["languages"] });
    // Another person's asking row never leaks into this person's list.
    const stranger = await seedPerson();
    await assessed(stranger, "stranger", "2026-07-01T02:00:00Z", {
      unanswered: [PROFICIENCY_FACT],
    });

    expect(
      await listFactSourceAssessmentPairsForPerson(t.db, { personId: person.id, limit: 500 }),
    ).toEqual([
      { organizationId: otherOrg, jobId: oldestGap },
      { organizationId, jobId: middleGap },
      { organizationId, jobId: newestAsk },
    ]);
    expect(
      await listFactSourceAssessmentPairsForPerson(t.db, { personId: person.id, limit: 1 }),
    ).toEqual([{ organizationId: otherOrg, jobId: oldestGap }]);
  });

  it("a row whose only records are question stubs is not a source; a requirement record or a served slot is", async () => {
    const person = await seedPerson();
    // A record of the retired question kind, as rows of an earlier release still hold it. A row that
    // holds nothing else has no fact a suggestion could come from.
    const QUESTION_STUB = {
      kind: "question",
      messageId: "0b54f38a-1f27-4b13-9c04-3e6a1d1f2a01",
      threadId: "9d1c2b3a-4e5f-4a6b-8c7d-0e1f2a3b4c5d",
      sectionId: "desiredSalary",
    };
    await assessed(person, "question-only", "2026-07-20T02:00:00Z", {
      unanswered: [QUESTION_STUB],
    });
    await assessed(person, "two-questions", "2026-07-21T02:00:00Z", {
      unanswered: [QUESTION_STUB, { ...QUESTION_STUB, sectionId: "work" }],
    });
    const requirementBeside = await assessed(
      person,
      "question-and-requirement",
      "2026-07-22T02:00:00Z",
      {
        unanswered: [QUESTION_STUB, PROFICIENCY_FACT],
      },
    );
    const requirementOnly = await assessed(person, "requirement", "2026-07-23T02:00:00Z", {
      unanswered: [PROFICIENCY_FACT],
    });
    const servedSlot = await assessed(person, "served-slot", "2026-07-24T02:00:00Z", {
      gaps: ["skills"],
      unanswered: [QUESTION_STUB],
    });

    expect(
      await listFactSourceAssessmentPairsForPerson(t.db, { personId: person.id, limit: 500 }),
    ).toEqual([
      { organizationId, jobId: requirementBeside },
      { organizationId, jobId: requirementOnly },
      { organizationId, jobId: servedSlot },
    ]);
  });

  it("skips a row stamped with an organization that does not own the job, and reads empty for a garbage id", async () => {
    const person = await seedPerson();
    const { id: jobId } = await seedJob(IN_FRAME);
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Separate Company" }).returning(),
    ).id;
    await upsertCandidateJobAssessment(
      t.db,
      { organizationId: otherOrg },
      {
        personId: person.id,
        jobId,
        payload,
        inputDigest: "digest-of-a-stranger",
      },
    );

    expect(
      await listFactSourceAssessmentPairsForPerson(t.db, { personId: person.id, limit: 500 }),
    ).toEqual([]);
    expect(
      await listFactSourceAssessmentPairsForPerson(t.db, { personId: "not-a-uuid", limit: 500 }),
    ).toEqual([]);
  });
});
