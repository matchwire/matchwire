import {
  type CandidateProfile,
  JOB_BRIEF_FIELD_MAX_LENGTH,
  JOB_FIT_REJUDGE_TASK,
  type JobBrief,
  jobFitRejudgeJobKey,
  type RequisitionState,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  adoptOrgBriefDefaults,
  getEffectiveJobBriefRecord,
  getJobBrief,
  getJobBriefRecord,
  JobBriefProhibitedError,
  JobBriefRefusedError,
  saveJobBrief,
  saveJobBriefOrgOverride,
} from "./job-briefs";
import { saveOrgBriefDefaults } from "./org-brief-defaults";
import {
  candidacies,
  jobBriefs,
  jobBriefVersions,
  jobs,
  organizations,
  persons,
  requisitions,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { waitForLockWaiters } from "./testing/lock-waiters";

/**
 * Real-database coverage of the `job_briefs` choke pair: save→get roundtrip,
 * whole-
 * document upsert (one row per job), partial input = null, cross-organization
 * invisibility with zero-oracle refusals, the closed-seat guard
 * (filled/closed refuse; none/open/on_hold write), job DELETE cascade, and
 * parse failure = zero writes. Real database per ADR-0056.
 */

const fullBrief = {
  meetCriteria: "Meet candidates who explain design decisions in their own words",
  declineCriteria: "Decline candidates seeking management only",
  salaryLatitude: "Up to 9.5 million yen. Negotiable for strong results",
  talkingPoints: "First SRE responsible for on-call design",
};

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const otherContext = () => ({ organizationId: otherOrganizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

async function seedJob(overrides: { organizationId?: string; title?: string } = {}) {
  const owner = overrides.organizationId ?? organizationId;
  const title = overrides.title ?? "Founding SRE";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
}

async function seedRequisition(jobId: string, state: RequisitionState) {
  return first(
    await t.db
      .insert(requisitions)
      .values({ organizationId: organizationId, jobId, state })
      .returning(),
  );
}

/**
 * The derivation-closed fact pattern uses a job with a `converted`
 * candidacy that was unpublished while its seat stayed `open` (the human
 * walk never touches the seat). Direct-INSERT fixture, this file's existing
 * requisition posture; the full choke-driven walk lives in
 * `job-board.integration.test.ts` and the web route tests.
 */
async function seedDerivedFilledJob(): Promise<string> {
  const job = await seedJob();
  const seat = await seedRequisition(job.id, "open");
  const hire = first(
    await t.db
      .insert(persons)
      .values({
        name: "Converted Hire",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Converted Hire" },
        } as CandidateProfile,
      })
      .returning(),
  );
  await t.db.insert(candidacies).values({
    organizationId: organizationId,
    requisitionId: seat.id,
    personId: hire.id,
    state: "converted",
    appliedAt: new Date(),
    stateChangedAt: new Date(),
  });
  await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, job.id));
  return job.id;
}

describe("job-brief choke points", () => {
  it("reading a saved job brief returns the full brief", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual(fullBrief);
  });

  it("a job without a brief reads null", async () => {
    const job = await seedJob();
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toBeNull();
  });

  it("a second save replaces the same row (upsert — one row per job, omitted fields → null)", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    const [before] = await t.db.select().from(jobBriefs);

    // Push updated_at into the past so the upsert's refresh is observable.
    const stale = new Date(Date.now() - 60_000);
    await t.db.update(jobBriefs).set({ updatedAt: stale }).where(eq(jobBriefs.jobId, job.id));

    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "Revised meeting criteria" },
    });

    const rows = await t.db.select().from(jobBriefs);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(before?.id);
    expect(rows[0]?.updatedAt.getTime()).toBeGreaterThan(stale.getTime());
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual({
      meetCriteria: "Revised meeting criteria",
      declineCriteria: null,
      salaryLatitude: null,
      talkingPoints: null,
    });
  });

  it("saves partial input with null for blank or whitespace fields", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "  Meeting criteria  ", declineCriteria: "", salaryLatitude: "   " },
    });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual({
      meetCriteria: "Meeting criteria",
      declineCriteria: null,
      salaryLatitude: null,
      talkingPoints: null,
    });
  });

  it("talkingPoints roundtrips: value / empty→null / omit→null (whole-document semantics)", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { talkingPoints: "  Explain the challenge before the metrics  " },
    });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toMatchObject({
      talkingPoints: "Explain the challenge before the metrics",
    });

    await saveJobBrief(t.db, context(), { jobId: job.id, brief: { talkingPoints: "   " } });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toMatchObject({
      talkingPoints: null,
    });

    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { talkingPoints: "Talking point to keep", meetCriteria: "Meeting criteria" },
    });
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "Meeting criteria" },
    });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toMatchObject({
      talkingPoints: null,
    });
  });

  it("an all-null save still upserts the row (never DELETE)", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: {} });
    const rows = await t.db.select().from(jobBriefs);
    expect(rows).toHaveLength(1);
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual({
      meetCriteria: null,
      declineCriteria: null,
      salaryLatitude: null,
      talkingPoints: null,
    });
  });

  it("another organization's context reads null (invisible, not an error)", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await expect(getJobBrief(t.db, otherContext(), job.id)).resolves.toBeNull();
  });

  it("a cross-organization save refuses with job_not_found and writes nothing", async () => {
    const job = await seedJob();
    await expect(
      saveJobBrief(t.db, otherContext(), { jobId: job.id, brief: fullBrief }),
    ).rejects.toMatchObject({ name: "JobBriefRefusedError", reason: "job_not_found" });
    await expect(t.db.select().from(jobBriefs)).resolves.toHaveLength(0);
  });

  it("a garbage jobId is the same indistinguishable refusal (no existence oracle)", async () => {
    await expect(
      saveJobBrief(t.db, context(), { jobId: "not-a-uuid", brief: fullBrief }),
    ).rejects.toMatchObject({ name: "JobBriefRefusedError", reason: "job_not_found" });
    await expect(
      saveJobBrief(t.db, context(), {
        jobId: "00000000-0000-4000-8000-000000000000",
        brief: fullBrief,
      }),
    ).rejects.toMatchObject({ name: "JobBriefRefusedError", reason: "job_not_found" });
    await expect(getJobBrief(t.db, context(), "not-a-uuid")).resolves.toBeNull();
    await expect(t.db.select().from(jobBriefs)).resolves.toHaveLength(0);
  });

  it.each(["filled", "closed"] as const)(
    "a %s requisition refuses the save with job_closed and writes nothing",
    async (state) => {
      const job = await seedJob();
      await seedRequisition(job.id, state);
      await expect(
        saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief }),
      ).rejects.toMatchObject({ name: "JobBriefRefusedError", reason: "job_closed" });
      await expect(t.db.select().from(jobBriefs)).resolves.toHaveLength(0);
    },
  );

  it.each(["open", "on_hold"] as const)("a %s requisition stays writable", async (state) => {
    const job = await seedJob();
    await seedRequisition(job.id, state);
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual(fullBrief);
  });

  it("a job with no requisition row stays writable (Stage1 implicit seat)", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual(fullBrief);
  });

  it("rejects unpublished jobs with hires as job_closed until republication", async () => {
    const jobId = await seedDerivedFilledJob();
    await expect(saveJobBrief(t.db, context(), { jobId, brief: fullBrief })).rejects.toMatchObject({
      name: "JobBriefRefusedError",
      reason: "job_closed",
    });
    await expect(t.db.select().from(jobBriefs)).resolves.toHaveLength(0);

    // Republishing is the only verb that clears this derivation, so it opens the choke too.
    await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, jobId));
    await saveJobBrief(t.db, context(), { jobId, brief: fullBrief });
    await expect(getJobBrief(t.db, context(), jobId)).resolves.toEqual(fullBrief);
  });

  it("published jobs with hires remain writable without triggering filled", async () => {
    const jobId = await seedDerivedFilledJob();
    await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, jobId));
    await saveJobBrief(t.db, context(), { jobId, brief: fullBrief });
    await expect(getJobBrief(t.db, context(), jobId)).resolves.toEqual(fullBrief);
  });

  it("reopening a closed seat makes the brief writable again", async () => {
    const job = await seedJob();
    const seat = await seedRequisition(job.id, "closed");
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief }),
    ).rejects.toMatchObject({ reason: "job_closed" });
    await t.db.update(requisitions).set({ state: "open" }).where(eq(requisitions.id, seat.id));
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual(fullBrief);
  });

  it("deleting the job cascades the brief away", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await t.db.delete(jobs).where(eq(jobs.id, job.id));
    await expect(t.db.select().from(jobBriefs)).resolves.toHaveLength(0);
  });

  it("parse failure = zero writes (ADR-0065 contract-at-boundary)", async () => {
    const job = await seedJob();
    const oversized = { meetCriteria: "a".repeat(10_001) };
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, brief: oversized }),
    ).rejects.toThrow();
    await expect(t.db.select().from(jobBriefs)).resolves.toHaveLength(0);

    // A failed replacement leaves the stored document untouched too.
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, brief: oversized }),
    ).rejects.toThrow();
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual(fullBrief);
  });

  it("each organization keeps its own brief for its own job", async () => {
    const job = await seedJob();
    const otherJob = await seedJob({
      organizationId: otherOrganizationId,
      title: "Other organization job",
    });
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await saveJobBrief(t.db, otherContext(), {
      jobId: otherJob.id,
      brief: { talkingPoints: "Another organization talking point" },
    });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual(fullBrief);
    await expect(getJobBrief(t.db, otherContext(), otherJob.id)).resolves.toEqual({
      meetCriteria: null,
      declineCriteria: null,
      salaryLatitude: null,
      talkingPoints: "Another organization talking point",
    });
  });
});

describe("brief versioning", () => {
  const snapshots = async (jobId: string) =>
    await t.db
      .select()
      .from(jobBriefVersions)
      .where(eq(jobBriefVersions.jobId, jobId))
      .orderBy(jobBriefVersions.version);

  it("first save is v1 and appends one snapshot", async () => {
    const job = await seedJob();
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief }),
    ).resolves.toEqual({ version: 1 });
    const rows = await snapshots(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.version).toBe(1);
    await expect(getJobBriefRecord(t.db, context(), job.id)).resolves.toEqual({
      brief: fullBrief,
      version: 1,
    });
  });

  it("a real change increments and snapshots; a no-change save does neither", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });

    // Identical document — including the trim/empty→null normalization the
    // contract applies to raw form strings — mints NO new version.
    await expect(
      saveJobBrief(t.db, context(), {
        jobId: job.id,
        brief: { ...fullBrief, meetCriteria: `  ${fullBrief.meetCriteria}  ` },
      }),
    ).resolves.toEqual({ version: 1 });
    expect(await snapshots(job.id)).toHaveLength(1);

    const changed = { ...fullBrief, meetCriteria: "Meet independent workers" };
    await expect(saveJobBrief(t.db, context(), { jobId: job.id, brief: changed })).resolves.toEqual(
      { version: 2 },
    );
    const rows = await snapshots(job.id);
    expect(rows.map((row) => row.version)).toEqual([1, 2]);
    await expect(getJobBriefRecord(t.db, context(), job.id)).resolves.toEqual({
      brief: changed,
      version: 2,
    });
  });

  it("a pre-versioning row is adopted as v1 (DEFAULT) and the next change becomes v2", async () => {
    const job = await seedJob();
    // Insert directly to exercise a row written before this field existed.
    await t.db.insert(jobBriefs).values({
      organizationId: organizationId,
      jobId: job.id,
      meetCriteria: fullBrief.meetCriteria,
      declineCriteria: null,
      salaryLatitude: null,
      talkingPoints: null,
    });
    await expect(getJobBriefRecord(t.db, context(), job.id)).resolves.toMatchObject({ version: 1 });
    await expect(
      saveJobBrief(t.db, context(), {
        jobId: job.id,
        brief: { meetCriteria: "Revise meeting criteria" },
      }),
    ).resolves.toEqual({ version: 2 });
    const rows = await snapshots(job.id);
    expect(rows.map((row) => row.version)).toEqual([2]);
  });

  it("deleting the job cascades the snapshots away", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await t.db.delete(jobs).where(eq(jobs.id, job.id));
    expect(await snapshots(job.id)).toHaveLength(0);
  });

  it("a save carrying the version it read refuses brief_moved with zero writes once the brief moved past it", async () => {
    const job = await seedJob();
    // 0 = the caller saw no brief: the first save passes, a later one with 0 is stale.
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, expectedVersion: 0, brief: fullBrief }),
    ).resolves.toEqual({ version: 1 });
    const stored = await getJobBriefRecord(t.db, context(), job.id);
    const refused = await saveJobBrief(t.db, context(), {
      jobId: job.id,
      expectedVersion: 0,
      brief: { ...fullBrief, salaryLatitude: "Salary range from a stale read" },
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(JobBriefRefusedError);
    expect(refused).toMatchObject({ reason: "brief_moved" });
    await expect(getJobBriefRecord(t.db, context(), job.id)).resolves.toEqual(stored);
    expect(await snapshots(job.id)).toHaveLength(1);

    // The edit form keeps the same rule, and a stale edit is never handed the document.
    let handed = false;
    await expect(
      saveJobBrief(t.db, context(), {
        jobId: job.id,
        expectedVersion: 2,
        edit: (current) => {
          handed = true;
          return current;
        },
      }),
    ).rejects.toMatchObject({ reason: "brief_moved" });
    expect(handed).toBe(false);

    // The current version passes, in either form; omitted, the save is unchecked as before.
    await expect(
      saveJobBrief(t.db, context(), {
        jobId: job.id,
        expectedVersion: 1,
        edit: (current) => ({ ...current, talkingPoints: "Revision based on the version read" }),
      }),
    ).resolves.toEqual({ version: 2 });
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief }),
    ).resolves.toEqual({ version: 3 });
    expect((await snapshots(job.id)).map((row) => row.version)).toEqual([1, 2, 3]);
  });

  it("a refused save mints no version (zero-write refusals hold for versions too)", async () => {
    const job = await seedJob();
    await expect(
      saveJobBrief(t.db, otherContext(), { jobId: job.id, brief: fullBrief }),
    ).rejects.toMatchObject({ reason: "job_not_found" });
    expect(await snapshots(job.id)).toHaveLength(0);
    await expect(getJobBriefRecord(t.db, otherContext(), job.id)).resolves.toBeNull();
  });
});

describe("prohibited-criteria lint gate (ADR-0146)", () => {
  const prohibitedBrief = {
    meetCriteria: "Can discuss design decisions",
    declineCriteria: "35歳以下は見送る。外国籍の方も見送る。",
  };

  it("a prohibited document refuses with typed violations and writes NOTHING — no row, no version, no snapshot", async () => {
    const job = await seedJob();
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, brief: prohibitedBrief }),
    ).rejects.toMatchObject({
      name: "JobBriefProhibitedError",
      violations: [
        { field: "declineCriteria", entryId: "age-limit-ja", category: "age" },
        { field: "declineCriteria", entryId: "nationality-ja", category: "nationality_ethnicity" },
      ],
    });
    await expect(t.db.select().from(jobBriefs)).resolves.toHaveLength(0);
    await expect(t.db.select().from(jobBriefVersions)).resolves.toHaveLength(0);
  });

  it("the same document minus the prohibited part saves fine", async () => {
    const job = await seedJob();
    const rewritten = {
      meetCriteria: "Can discuss design decisions",
      declineCriteria:
        "Decline candidates with less than three years of implementation experience.",
    };
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, brief: rewritten }),
    ).resolves.toEqual({ version: 1 });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toMatchObject(rewritten);
  });

  it("a prohibited re-save leaves the stored document and its version untouched", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, brief: prohibitedBrief }),
    ).rejects.toBeInstanceOf(JobBriefProhibitedError);
    const record = await getJobBriefRecord(t.db, context(), job.id);
    expect(record?.version).toBe(1);
    expect(record?.brief).toEqual(fullBrief);
  });

  it("all four fields are gated — talkingPoints smuggling refuses too", async () => {
    const job = await seedJob();
    await expect(
      saveJobBrief(t.db, context(), {
        jobId: job.id,
        brief: { talkingPoints: "若手に限る前提で声をかける" },
      }),
    ).rejects.toMatchObject({
      violations: [{ field: "talkingPoints", entryId: "age-young-only-ja" }],
    });
    await expect(t.db.select().from(jobBriefs)).resolves.toHaveLength(0);
  });

  it("the lint refusal is identical for visible, cross-organization, and garbage job ids (no existence oracle)", async () => {
    const job = await seedJob();
    for (const [ctx, jobId] of [
      [context(), job.id],
      [otherContext(), job.id],
      [context(), "not-a-uuid"],
    ] as const) {
      await expect(
        saveJobBrief(t.db, ctx, { jobId, brief: prohibitedBrief }),
      ).rejects.toMatchObject({
        name: "JobBriefProhibitedError",
        violations: [
          { field: "declineCriteria", entryId: "age-limit-ja" },
          { field: "declineCriteria", entryId: "nationality-ja" },
        ],
      });
    }
    await expect(t.db.select().from(jobBriefs)).resolves.toHaveLength(0);
  });
});

let mwRowCounter = 0;
function mwRowId(): string {
  mwRowCounter += 1;
  return `00000000-0000-4000-9000-${String(mwRowCounter).padStart(12, "0")}`;
}

async function enqueuedTasks(): Promise<string[]> {
  const rows = await t.db.execute(sql`SELECT j.task_identifier FROM graphile_worker.jobs j`);
  return (rows.rows as Array<{ task_identifier: string }>).map((row) => row.task_identifier);
}

async function briefSnapshotCount(jobId: string): Promise<number> {
  const rows = await t.db.select().from(jobBriefVersions).where(eq(jobBriefVersions.jobId, jobId));
  return rows.length;
}

describe("the edit form builds on the document read under the job's row lock", () => {
  const empty = {
    meetCriteria: null,
    declineCriteria: null,
    salaryLatitude: null,
    talkingPoints: null,
  };
  const briefRows = async (jobId: string) =>
    await t.db.select().from(jobBriefs).where(eq(jobBriefs.jobId, jobId));
  const snapshotRows = async (jobId: string) =>
    await t.db.select().from(jobBriefVersions).where(eq(jobBriefVersions.jobId, jobId));
  /** Run the saves in the given order behind the held job row; a timed-out wait still releases it. */
  async function inOrder<T>(jobId: string, saves: ReadonlyArray<() => Promise<T>>): Promise<T[]> {
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = (): void => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const holder = t.db.transaction(async (tx) => {
      await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, jobId)).for("update");
      held();
      await released;
    });
    await holding;
    const started: Array<Promise<T>> = [];
    try {
      for (const save of saves) {
        started.push(save());
        await waitForLockWaiters(t.db, started.length);
      }
    } finally {
      release();
      await holder;
      await Promise.allSettled(started);
    }
    return await Promise.all(started);
  }

  it("a job without a brief hands the edit four nulls, and the result is stored as v1", async () => {
    const job = await seedJob();
    let seen: unknown;
    const saved = await saveJobBrief(t.db, context(), {
      jobId: job.id,
      edit: (current) => {
        seen = current;
        return { ...current, meetCriteria: "First person sentence" };
      },
    });
    expect(seen).toEqual(empty);
    expect(saved).toEqual({ version: 1 });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual({
      ...empty,
      meetCriteria: "First person sentence",
    });
  });

  it("an edit that writes on the document it was handed still stores the change, and the next save starts clean", async () => {
    const job = await seedJob();
    const other = await seedJob({ title: "another job" });
    const saved = await saveJobBrief(t.db, context(), {
      jobId: job.id,
      edit: (current) => Object.assign(current, { meetCriteria: "Sentence in supplied document" }),
    });
    expect(saved).toEqual({ version: 1 });
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual({
      ...empty,
      meetCriteria: "Sentence in supplied document",
    });
    let seen: unknown;
    await saveJobBrief(t.db, context(), {
      jobId: other.id,
      edit: (current) => {
        seen = { ...current };
        return current;
      },
    });
    expect(seen).toEqual(empty);
  });

  it("two edits land in order — the second is handed what the first stored, and both fields are kept", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    const seen: unknown[] = [];
    const [firstSave, secondSave] = await inOrder(job.id, [
      () =>
        saveJobBrief(t.db, context(), {
          jobId: job.id,
          edit: (current) => {
            seen.push(current);
            return { ...current, meetCriteria: "Criteria revised by first person" };
          },
        }),
      () =>
        saveJobBrief(t.db, context(), {
          jobId: job.id,
          edit: (current) => {
            seen.push(current);
            return { ...current, talkingPoints: "Talking point revised by second person" };
          },
        }),
    ]);
    expect(firstSave).toEqual({ version: 2 });
    expect(secondSave).toEqual({ version: 3 });
    expect(seen).toEqual([
      fullBrief,
      { ...fullBrief, meetCriteria: "Criteria revised by first person" },
    ]);
    await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual({
      ...fullBrief,
      meetCriteria: "Criteria revised by first person",
      talkingPoints: "Talking point revised by second person",
    });
  });

  it("two first edits on a job without a brief — both fields are stored and neither throws, every round", async () => {
    for (let round = 0; round < 20; round += 1) {
      const job = await seedJob({ title: `round ${round}` });
      const versions = await Promise.all([
        saveJobBrief(t.db, context(), {
          jobId: job.id,
          edit: (current) => ({ ...current, meetCriteria: "First person sentence" }),
        }),
        saveJobBrief(t.db, context(), {
          jobId: job.id,
          edit: (current) => ({ ...current, declineCriteria: "Second person sentence" }),
        }),
      ]);
      expect(versions.map((saved) => saved.version).sort()).toEqual([1, 2]);
      await expect(getJobBrief(t.db, context(), job.id)).resolves.toEqual({
        ...empty,
        meetCriteria: "First person sentence",
        declineCriteria: "Second person sentence",
      });
    }
  });

  it("an edit that returns a prohibited document refuses with the typed violations and changes no row", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    const briefBefore = await briefRows(job.id);
    const snapshotsBefore = await snapshotRows(job.id);

    await expect(
      saveJobBrief(t.db, context(), {
        jobId: job.id,
        edit: (current) => ({
          ...current,
          declineCriteria: `${current.declineCriteria}\n\n35歳以下は見送る`,
        }),
      }),
    ).rejects.toMatchObject({
      name: "JobBriefProhibitedError",
      violations: [{ field: "declineCriteria", entryId: "age-limit-ja", category: "age" }],
    });

    expect(await briefRows(job.id)).toEqual(briefBefore);
    expect(await snapshotRows(job.id)).toEqual(snapshotsBefore);
  });

  it("an edit that throws, or returns a document the contract rejects, changes no row", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    const briefBefore = await briefRows(job.id);

    await expect(
      saveJobBrief(t.db, context(), {
        jobId: job.id,
        edit: () => {
          throw new Error("the caller changed its mind");
        },
      }),
    ).rejects.toThrow("the caller changed its mind");
    await expect(
      saveJobBrief(t.db, context(), {
        jobId: job.id,
        edit: (current) => ({
          ...current,
          meetCriteria: "a".repeat(JOB_BRIEF_FIELD_MAX_LENGTH + 1),
        }),
      }),
    ).rejects.toMatchObject({ name: "ZodError" });

    expect(await briefRows(job.id)).toEqual(briefBefore);
    expect(await snapshotRows(job.id)).toHaveLength(1);
  });

  it("an edit refuses a closed seat and an invisible job before it runs", async () => {
    const job = await seedJob();
    let ran = false;
    const edit = (current: JobBrief) => {
      ran = true;
      return current;
    };
    await expect(saveJobBrief(t.db, otherContext(), { jobId: job.id, edit })).rejects.toMatchObject(
      { reason: "job_not_found" },
    );
    await seedRequisition(job.id, "closed");
    await expect(saveJobBrief(t.db, context(), { jobId: job.id, edit })).rejects.toMatchObject({
      reason: "job_closed",
    });
    expect(ran).toBe(false);
    expect(await briefRows(job.id)).toHaveLength(0);
  });
});

describe("org-defaults pin", () => {
  beforeEach(async () => {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  it("an organization without defaults pins 0 and behaves exactly as before — effective ≡ authored", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    const [row] = await t.db.select().from(jobBriefs).where(eq(jobBriefs.jobId, job.id));
    expect(row?.orgDefaultsVersion).toBe(0);
    expect(row?.orgOverrides).toEqual({});
    const record = await getEffectiveJobBriefRecord(t.db, context(), job.id);
    expect(record?.effective).toEqual(record?.brief);
    expect(record?.currentOrgDefaultsVersion).toBe(0);
  });

  it("the first save pins the CURRENT org version, and a later org save moves NOTHING on this job", async () => {
    const meetRow = { id: mwRowId(), category: "meet" as const, text: "Meet self-starters" };
    await saveOrgBriefDefaults(t.db, context(), { doc: { rows: [meetRow] } });
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "This role requires professional Rust experience" },
    });
    const before = await getEffectiveJobBriefRecord(t.db, context(), job.id);
    expect(before?.orgDefaultsVersion).toBe(1);
    expect(before?.effective.meetCriteria).toBe(
      "Meet self-starters\n\nThis role requires professional Rust experience",
    );
    expect(before?.brief.meetCriteria).toBe("This role requires professional Rust experience");

    await saveOrgBriefDefaults(t.db, context(), {
      doc: {
        rows: [meetRow, { id: mwRowId(), category: "decline" as const, text: "Passive attitude" }],
      },
    });
    const after = await getEffectiveJobBriefRecord(t.db, context(), job.id);
    expect(after?.effective).toEqual(before?.effective);
    expect(after?.version).toBe(before?.version);
    expect(after?.orgDefaultsVersion).toBe(1);
    expect(after?.currentOrgDefaultsVersion).toBe(2);
    expect(await enqueuedTasks()).not.toContain("agent:job_fit_rejudge");
  });

  it("an effective-unchanged save is a no-op (no version, no snapshot)", async () => {
    await saveOrgBriefDefaults(t.db, context(), {
      doc: { rows: [{ id: mwRowId(), category: "meet", text: "Meet self-starters" }] },
    });
    const job = await seedJob();
    await saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief });
    await expect(
      saveJobBrief(t.db, context(), { jobId: job.id, brief: fullBrief }),
    ).resolves.toEqual({ version: 1 });
    expect(await briefSnapshotCount(job.id)).toBe(1);
  });

  it("a cross-segment composition that violates the lexicon refuses the save — inherited row + authored text", async () => {
    // The org row alone and the authored text alone are both clean.
    // The combined meet field contains the normalized upper age limit of 35.
    await saveOrgBriefDefaults(t.db, context(), {
      doc: { rows: [{ id: mwRowId(), category: "meet", text: "Common threshold is 35" }] },
    });
    const job = await seedJob();
    const refusal = await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "歳以下という表現は使わず現場の話を聞く" },
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(JobBriefProhibitedError);
    expect((refusal as JobBriefProhibitedError).violations[0]).toMatchObject({
      field: "meetCriteria",
      entryId: "age-limit-ja",
    });
    expect(await t.db.select().from(jobBriefs).where(eq(jobBriefs.jobId, job.id))).toEqual([]);
  });
});

describe("org-override verb", () => {
  beforeEach(async () => {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  async function seedDefaultsAndBrief(): Promise<{
    jobId: string;
    salaryRow: { id: string; category: "salary"; text: string };
  }> {
    const salaryRow = {
      id: mwRowId(),
      category: "salary" as const,
      text: "Maximum of 9 million yen",
    };
    const avoidRow = {
      id: mwRowId(),
      category: "avoid" as const,
      text: "Pressure through comparisons",
    };
    await saveOrgBriefDefaults(t.db, context(), { doc: { rows: [salaryRow, avoidRow] } });
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "An honest person" },
    });
    return { jobId: job.id, salaryRow };
  }

  it("a rowId outside the pinned document refuses typed with zero writes", async () => {
    const { jobId } = await seedDefaultsAndBrief();
    const before = await getEffectiveJobBriefRecord(t.db, context(), jobId);
    for (const rowId of ["garbage", mwRowId()]) {
      const refusal = await saveJobBriefOrgOverride(t.db, context(), {
        jobId,
        rowId,
        override: { text: "Rewrite" },
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(JobBriefRefusedError);
      expect((refusal as JobBriefRefusedError).reason).toBe("org_row_not_found");
    }
    expect(await getEffectiveJobBriefRecord(t.db, context(), jobId)).toEqual(before);
  });

  it("a row named in upper case is the same row, and the override is kept under the row's own id", async () => {
    // A row id with letters in it: the counter ids above read the same in either case.
    const row = {
      id: "0000abcd-0000-4000-9000-00000000abcd",
      category: "salary" as const,
      text: "Maximum of 9 million yen",
    };
    await saveOrgBriefDefaults(t.db, context(), { doc: { rows: [row] } });
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "An honest person" },
    });
    await expect(
      saveJobBriefOrgOverride(t.db, context(), {
        jobId: job.id,
        rowId: row.id.toUpperCase(),
        override: { text: "Up to 12 million yen for this role" },
      }),
    ).resolves.toEqual({ version: 2 });
    const record = await getEffectiveJobBriefRecord(t.db, context(), job.id);
    expect(record?.orgOverrides).toEqual({
      [row.id]: { text: "Up to 12 million yen for this role" },
    });
    expect(record?.effective.salaryLatitude).toBe("Up to 12 million yen for this role");
    await expect(
      saveJobBriefOrgOverride(t.db, context(), {
        jobId: job.id,
        rowId: row.id.toUpperCase(),
        override: null,
      }),
    ).resolves.toEqual({ version: 3 });
    expect((await getEffectiveJobBriefRecord(t.db, context(), job.id))?.orgOverrides).toEqual({});
  });

  it("replace → suppress → back-to-inherited each move the version exactly when effective changes", async () => {
    const { jobId, salaryRow } = await seedDefaultsAndBrief();
    // replace: v2
    await expect(
      saveJobBriefOrgOverride(t.db, context(), {
        jobId,
        rowId: salaryRow.id,
        override: { text: "Up to 12 million yen for this role" },
      }),
    ).resolves.toEqual({ version: 2 });
    let record = await getEffectiveJobBriefRecord(t.db, context(), jobId);
    expect(record?.effective.salaryLatitude).toBe("Up to 12 million yen for this role");
    expect(record?.orgOverrides[salaryRow.id]).toEqual({
      text: "Up to 12 million yen for this role",
    });
    // suppress: v3
    await expect(
      saveJobBriefOrgOverride(t.db, context(), {
        jobId,
        rowId: salaryRow.id,
        override: { suppressed: true },
      }),
    ).resolves.toEqual({ version: 3 });
    record = await getEffectiveJobBriefRecord(t.db, context(), jobId);
    expect(record?.effective.salaryLatitude).toBeNull();
    // back to inherited: v4
    await expect(
      saveJobBriefOrgOverride(t.db, context(), { jobId, rowId: salaryRow.id, override: null }),
    ).resolves.toEqual({ version: 4 });
    record = await getEffectiveJobBriefRecord(t.db, context(), jobId);
    expect(record?.effective.salaryLatitude).toBe("Maximum of 9 million yen");
    expect(record?.orgOverrides).toEqual({});
    // one version row per minted version
    const snapshots = await t.db
      .select()
      .from(jobBriefVersions)
      .where(eq(jobBriefVersions.jobId, jobId))
      .orderBy(jobBriefVersions.version);
    expect(snapshots.map((row) => row.version)).toEqual([1, 2, 3, 4]);
    // a "write"-verb never enqueues the rejudge — the daily scan picks it up
    expect(await enqueuedTasks()).not.toContain("agent:job_fit_rejudge");
  });

  it("a state-only override (row's own text) persists WITHOUT minting a version or snapshot", async () => {
    const { jobId, salaryRow } = await seedDefaultsAndBrief();
    await expect(
      saveJobBriefOrgOverride(t.db, context(), {
        jobId,
        rowId: salaryRow.id,
        override: { text: salaryRow.text },
      }),
    ).resolves.toEqual({ version: 1 });
    const record = await getEffectiveJobBriefRecord(t.db, context(), jobId);
    expect(record?.orgOverrides[salaryRow.id]).toEqual({ text: salaryRow.text });
    expect(await briefSnapshotCount(jobId)).toBe(1);
  });

  it("an override on a brief-less job doubles as the first save — pin minted at the current version", async () => {
    const { salaryRow } = await seedDefaultsAndBrief();
    const bare = await seedJob({ title: "Second seat" });
    await expect(
      saveJobBriefOrgOverride(t.db, context(), {
        jobId: bare.id,
        rowId: salaryRow.id,
        override: { suppressed: true },
      }),
    ).resolves.toEqual({ version: 1 });
    const record = await getEffectiveJobBriefRecord(t.db, context(), bare.id);
    expect(record?.orgDefaultsVersion).toBe(1);
    expect(record?.brief).toEqual({
      meetCriteria: null,
      declineCriteria: null,
      salaryLatitude: null,
      talkingPoints: null,
    });
    expect(record?.effective.salaryLatitude).toBeNull();
  });

  it("an override text that violates the lexicon refuses with the field and expression — nothing written", async () => {
    const { jobId, salaryRow } = await seedDefaultsAndBrief();
    const refusal = await saveJobBriefOrgOverride(t.db, context(), {
      jobId,
      rowId: salaryRow.id,
      override: { text: "35歳以下なら1200万円まで" },
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(JobBriefProhibitedError);
    expect((refusal as JobBriefProhibitedError).violations[0]).toMatchObject({
      field: "salaryLatitude",
      entryId: "age-limit-ja",
      expression: "35歳以下",
    });
    const record = await getEffectiveJobBriefRecord(t.db, context(), jobId);
    expect(record?.orgOverrides).toEqual({});
    expect(record?.version).toBe(1);
  });
});

describe("adoption transaction", () => {
  beforeEach(async () => {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  async function seedBehindJob(): Promise<{
    jobId: string;
    removedRow: { id: string; category: "decline"; text: string };
    addedRow: { id: string; category: "talking"; text: string };
  }> {
    const keptRow = { id: mwRowId(), category: "meet" as const, text: "Meet self-starters" };
    const removedRow = { id: mwRowId(), category: "decline" as const, text: "Passive attitude" };
    await saveOrgBriefDefaults(t.db, context(), { doc: { rows: [keptRow, removedRow] } });
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "An honest person" },
    });
    const addedRow = { id: mwRowId(), category: "talking" as const, text: "Social impact" };
    await saveOrgBriefDefaults(t.db, context(), { doc: { rows: [keptRow, addedRow] } });
    return { jobId: job.id, removedRow, addedRow };
  }

  it("a stale toVersion refuses defaults_moved with zero writes", async () => {
    const { jobId } = await seedBehindJob();
    const before = await getEffectiveJobBriefRecord(t.db, context(), jobId);
    const refusal = await adoptOrgBriefDefaults(t.db, context(), { jobId, toVersion: 1 }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(JobBriefRefusedError);
    expect((refusal as JobBriefRefusedError).reason).toBe("defaults_moved");
    expect(await getEffectiveJobBriefRecord(t.db, context(), jobId)).toEqual(before);
    expect(await enqueuedTasks()).not.toContain("agent:job_fit_rejudge");
  });

  it("adopting composes the new version, prunes orphans, snapshots, and atomically enqueues the rejudge", async () => {
    const { jobId, removedRow, addedRow } = await seedBehindJob();
    // an override on the row v2 removed — adoption prunes it
    await saveJobBriefOrgOverride(t.db, context(), {
      jobId,
      rowId: removedRow.id,
      override: { text: "This job allows a passive approach" },
    });
    // An earlier trigger of the same job's re-judgment is already
    // pending (any of the five callers) — the adoption's keyed enqueue must
    // FOLD onto it under graphile's replace mode, never stack a second row.
    await t.db.execute(
      sql`SELECT graphile_worker.add_job(
        ${JOB_FIT_REJUDGE_TASK},
        payload := ${JSON.stringify({ organizationId, jobId })}::json,
        job_key := ${jobFitRejudgeJobKey(jobId)}::text
      )`,
    );
    await expect(adoptOrgBriefDefaults(t.db, context(), { jobId, toVersion: 2 })).resolves.toEqual({
      version: 3,
      effectiveChanged: true,
    });
    const record = await getEffectiveJobBriefRecord(t.db, context(), jobId);
    expect(record?.orgDefaultsVersion).toBe(2);
    expect(record?.currentOrgDefaultsVersion).toBe(2);
    expect(record?.orgOverrides).toEqual({});
    expect(record?.effective.declineCriteria).toBeNull();
    expect(record?.effective.talkingPoints).toBe(addedRow.text);
    const snapshots = await t.db
      .select()
      .from(jobBriefVersions)
      .where(eq(jobBriefVersions.jobId, jobId))
      .orderBy(jobBriefVersions.version);
    expect(snapshots.at(-1)?.version).toBe(3);
    // Keyed per job: the pre-seeded pending trigger and the
    // adoption's own enqueue folded into ONE row carrying the job key.
    const rejudgeRows = await t.db.execute(
      sql`SELECT j.payload, j.key FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}`,
    );
    expect(rejudgeRows.rows).toEqual([
      { payload: { organizationId, jobId }, key: jobFitRejudgeJobKey(jobId) },
    ]);
  });

  it("an adoption that changes nothing effective moves ONLY the pin — no version, no snapshot, no enqueue", async () => {
    const keptRow = { id: mwRowId(), category: "meet" as const, text: "Old sentence" };
    await saveOrgBriefDefaults(t.db, context(), { doc: { rows: [keptRow] } });
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "An honest person" },
    });
    // the job overrides the row; the org then revises the same row's text
    await saveJobBriefOrgOverride(t.db, context(), {
      jobId: job.id,
      rowId: keptRow.id,
      override: { text: "Sentence for this job" },
    });
    await saveOrgBriefDefaults(t.db, context(), {
      doc: { rows: [{ ...keptRow, text: "New sentence" }] },
    });
    const versionsBefore = await briefSnapshotCount(job.id);
    await expect(
      adoptOrgBriefDefaults(t.db, context(), { jobId: job.id, toVersion: 2 }),
    ).resolves.toEqual({ version: 2, effectiveChanged: false });
    const record = await getEffectiveJobBriefRecord(t.db, context(), job.id);
    expect(record?.orgDefaultsVersion).toBe(2);
    expect(record?.version).toBe(2);
    expect(await briefSnapshotCount(job.id)).toBe(versionsBefore);
    expect(await enqueuedTasks()).not.toContain("agent:job_fit_rejudge");
  });

  it("a lint-violating adoption aborts WHOLE — the pin stays behind and the mark remains", async () => {
    // v1: clean row; the job authors a text that composes cleanly with it.
    const row = { id: mwRowId(), category: "meet" as const, text: "Ask about the team" };
    await saveOrgBriefDefaults(t.db, context(), { doc: { rows: [row] } });
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "歳以下という表現は使わず現場の話を聞く" },
    });
    // v2 revises the row to end in digits — alone clean, composed it reads
    // the upper age limit of 35 against this job's authored text.
    await saveOrgBriefDefaults(t.db, context(), {
      doc: { rows: [{ ...row, text: "Common threshold is 35" }] },
    });
    const before = await getEffectiveJobBriefRecord(t.db, context(), job.id);
    const refusal = await adoptOrgBriefDefaults(t.db, context(), {
      jobId: job.id,
      toVersion: 2,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(JobBriefProhibitedError);
    const after = await getEffectiveJobBriefRecord(t.db, context(), job.id);
    expect(after).toEqual(before);
    expect(after?.orgDefaultsVersion).toBe(1);
    expect(after?.currentOrgDefaultsVersion).toBe(2);
    expect(await enqueuedTasks()).not.toContain("agent:job_fit_rejudge");
  });
});
