import {
  type JobPostingCommit,
  editionMetadataSlot,
  jobPostingAfterCommitSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import { restoreCommunityEdition } from "./testing/pair-milestones";
import {
  type CandidateProfile,
  canonicalizeJobLocations,
  JOB_DESCRIPTION_MAX_LENGTH,
  JOB_POSTING_VERSION,
  type JobPosting,
  STRING_SHORT_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { asc, eq, sql } from "drizzle-orm";
import { onTestFinished, afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createJobPosting,
  deleteDraftJob,
  getJobFacts,
  getJobPosting,
  getJobPostingsByIds,
  JOB_POSTING_KEYED_FETCH_MAX_IDS,
  JobPostingNotPublishableError,
  listPublishedJobIdsForOrganizations,
  JobPostingRefusedError,
  JobPostingVersionConflictError,
  listJobPostings,
  listJobPostingSelectors,
  publishJobPosting,
  publishJobPublishedNotifications,
  saveJobPosting,
  unpublishJobPosting,
} from "./job-posting";
import { saveJobBrief } from "./job-briefs";
import { getJobPeople, JobStaffRefusedError } from "./job-staff";
import { jobPublicationOutbox } from "./schema";
import { registerMatchDeclineCore } from "./match-declines";
import { type AnyDb, withTransaction } from "./transaction";
import { ORGANIZATION_SEARCH_MAX_LIMIT, renameOrganization } from "./org";
import { CANDIDATE_OR_ENGINE_VIEWER } from "./job-visibility";
import {
  candidacies,
  interests,
  jobBriefs,
  jobs,
  jobStaffAssignments,
  jobVersions,
  matchDeclines,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  requisitions,
} from "./schema";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { behindUncommitted, observe, pair, until } from "./testing/lock-race";
import { seedOccupationRows } from "./testing/occupation-rows";
import { OccupationUnknownError } from "./occupations";

/** Integration tests for the job-posting choke points against a real database, as required by ADR-0056. */

/** Minimal valid posting — a legitimate half-finished draft. */
const draft = (overrides: Partial<JobPosting> = {}): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
  ...overrides,
});

/** Fully-specified posting — every statutory publish item met. */
const publishable = (overrides: Partial<JobPosting> = {}): JobPosting =>
  draft({
    jobLocation: "JP-13",
    baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
    laborConditions: {
      placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
      placeOfWorkChangeScope: "Company-designated offices",
      workScopeChange: "Duties assigned by the company",
      contractPeriod: { type: "indefinite" },
      probation: { exists: true, detail: "Three months with unchanged terms" },
      workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
      socialInsurance: ["health_insurance", "employees_pension"],
      smokingPolicy: { measures: "no_smoking_indoors" },
    },
    ...overrides,
  });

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
  // The save chokes refuse an occupation number that names no row, so the
  // fixtures' hard-coded numbers get their rows here.
  await seedOccupationRows(t.db, [
    { id: "00000000-0000-4000-8000-000000000053" },
    { id: "00000000-0000-4000-8000-00000000005e" },
    { id: "00000000-0000-4000-8000-00000000009d" },
  ]);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

const context = () => ({ organizationId });

async function versionsOf(jobId: string): Promise<number[]> {
  const rows = await t.db
    .select({ version: jobVersions.version })
    .from(jobVersions)
    .where(eq(jobVersions.jobId, jobId))
    .orderBy(asc(jobVersions.version));
  return rows.map((row) => row.version);
}

/** The recorded first publication of one job and of the organization. */
async function firstPublications(jobId: string) {
  const [job] = await t.db
    .select({ at: jobs.firstPublishedAt })
    .from(jobs)
    .where(eq(jobs.id, jobId));
  const organization = first(
    await t.db
      .select({ at: organizations.firstPublicationAt, jobId: organizations.firstPublicationJobId })
      .from(organizations)
      .where(eq(organizations.id, organizationId)),
  );
  return { job: job?.at ?? null, ...organization };
}

describe("createJobPosting", () => {
  it("inserts a DRAFT (published_at NULL, organization_id = organization, title synced) + version-1 row; round-trips via getJobPosting", async () => {
    const created = await createJobPosting(t.db, context(), { posting: draft() });
    expect(created.version).toBe(1);

    const row = first(await t.db.select().from(jobs).where(eq(jobs.id, created.jobId)));
    expect(row.publishedAt).toBeNull();
    expect(row.organizationId).toBe(organizationId);
    expect(row.title).toBe("Founding Engineer");
    expect(await versionsOf(created.jobId)).toEqual([1]);

    const loaded = await getJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      created.jobId,
    );
    expect(loaded).not.toBeNull();
    expect(loaded?.posting).toEqual(draft());
    expect(loaded?.version).toBe(1);
    expect(loaded?.publishedAt).toBeNull();
    expect(loaded?.organizationId).toBe(organizationId);
    expect(loaded?.updatedAt).toBeInstanceOf(Date);
  });

  it("canonicalizes the work-location pair at the choke", async () => {
    // Legacy single-field writer: folded into a one-entry list, single kept.
    const legacy = await createJobPosting(t.db, context(), {
      posting: draft({ jobLocation: "JP-13" }),
    });
    const legacyRow = first(await t.db.select().from(jobs).where(eq(jobs.id, legacy.jobId)));
    expect((legacyRow.posting as JobPosting).jobLocations).toEqual(["JP-13"]);
    expect((legacyRow.posting as JobPosting).jobLocation).toBe("JP-13");

    // Multi-site list: no single mirror (a false single value would mislead
    // legacy readers); the stored list is verbatim.
    const multi = await createJobPosting(t.db, context(), {
      posting: draft({ jobLocations: ["JP-13", "JP-27"] }),
    });
    const multiRow = first(await t.db.select().from(jobs).where(eq(jobs.id, multi.jobId)));
    expect((multiRow.posting as JobPosting).jobLocations).toEqual(["JP-13", "JP-27"]);
    expect((multiRow.posting as JobPosting).jobLocation).toBeUndefined();

    // saveJobPosting canonicalizes the same way (a one-region list mirrors).
    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId: multi.jobId,
        posting: draft({ jobLocations: ["JP-27"] }),
        expectedVersion: 1,
      },
    );
    const savedRow = first(await t.db.select().from(jobs).where(eq(jobs.id, multi.jobId)));
    expect((savedRow.posting as JobPosting).jobLocations).toEqual(["JP-27"]);
    expect((savedRow.posting as JobPosting).jobLocation).toBe("JP-27");
  });

  it("listJobPostings returns the organization's postings ordered by updated_at DESC", async () => {
    const a = await createJobPosting(t.db, context(), { posting: draft({ title: "Job A" }) });
    const b = await createJobPosting(t.db, context(), { posting: draft({ title: "Job B" }) });
    // Touch A so it becomes the most recently updated.
    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId: a.jobId,
        posting: draft({ title: "Job A v2" }),
        expectedVersion: 1,
      },
    );

    const listed = await listJobPostings(t.db, context(), { side: "staff", personId: null });
    expect(listed.map((record) => record.jobId)).toEqual([a.jobId, b.jobId]);
    expect(listed.map((record) => record.version)).toEqual([2, 1]);
  });
});

describe("the employer address is posting content the chokes store verbatim", () => {
  const address = "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo";
  const staffViewer = { side: "staff" as const, personId: null };

  it("createJobPosting stores the address verbatim, getJobPosting and the version-1 row return it, and a save without it clears it (whole-document replacement)", async () => {
    const created = await createJobPosting(t.db, context(), {
      posting: draft({ hiringOrganization: { name: "matchwire", address } }),
    });
    const loaded = await getJobPosting(t.db, context(), staffViewer, created.jobId);
    expect(loaded?.posting.hiringOrganization).toEqual({ name: "matchwire", address });
    const versionRow = first(
      await t.db
        .select({ posting: jobVersions.posting })
        .from(jobVersions)
        .where(eq(jobVersions.jobId, created.jobId)),
    );
    expect((versionRow.posting as JobPosting).hiringOrganization).toEqual({
      name: "matchwire",
      address,
    });

    await saveJobPosting(t.db, context(), staffViewer, {
      jobId: created.jobId,
      posting: draft(),
      expectedVersion: 1,
    });
    const reread = await getJobPosting(t.db, context(), staffViewer, created.jobId);
    expect(reread?.posting.hiringOrganization).toEqual({ name: "matchwire" });
    expect(await versionsOf(created.jobId)).toEqual([1, 2]);
  });

  it("no prefill: a staff person whose own row carries an email saves a posting with neither address nor contact, and the stored body has neither", async () => {
    const staff = first(
      await t.db
        .insert(persons)
        .values({
          name: "Recruiter",
          email: "hr@example.com",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Recruiter" } },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: staff.id, role: "member" });
    const created = await createJobPosting(t.db, context(), { posting: draft() });
    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: staff.id },
      {
        jobId: created.jobId,
        posting: draft({ title: "Founding Engineer v2" }),
        expectedVersion: 1,
      },
    );
    const row = first(await t.db.select().from(jobs).where(eq(jobs.id, created.jobId)));
    const stored = row.posting as JobPosting;
    expect(stored.hiringOrganization).toEqual({ name: "matchwire" });
    expect(stored.contact).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain("hr@example.com");
  });
});

describe("saveJobPosting", () => {
  it("appends version n+1, updates jobs.posting, and syncs the denormalized title", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });

    const updated = draft({ title: "Senior Founding Engineer", skills: ["TypeScript"] });
    const saved = await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        posting: updated,
        expectedVersion: 1,
      },
    );
    expect(saved.version).toBe(2);

    const row = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));
    expect(row.posting).toEqual(updated);
    expect(row.title).toBe("Senior Founding Engineer");
    expect(await versionsOf(jobId)).toEqual([1, 2]);
  });

  it("rejects an invalid posting (unknown key / bad enum) with ZodError and writes nothing", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    const before = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));

    for (const bad of [
      { ...draft(), unknownKey: 1 },
      draft({ employmentType: "GIG" as never }),
      draft({
        laborConditions: { workingHours: { start: "9:00", end: "18:00", overtime: false } },
      } as never),
    ]) {
      await expect(
        saveJobPosting(
          t.db,
          context(),
          { side: "staff", personId: null },
          { jobId, posting: bad as never, expectedVersion: 1 },
        ),
      ).rejects.toMatchObject({ name: "ZodError" });
    }

    expect(first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)))).toEqual(before);
    expect(await versionsOf(jobId)).toEqual([1]);
  });

  it("rejects an over-ceiling title/description at both write chokes with ZodError and writes nothing (ADR-0153)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    const before = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));

    const overTitle = draft({ title: "a".repeat(STRING_SHORT_MAX_LENGTH + 1) });
    const overDescription = draft({
      description: "a".repeat(JOB_DESCRIPTION_MAX_LENGTH + 1),
    });
    for (const bad of [overTitle, overDescription]) {
      await expect(createJobPosting(t.db, context(), { posting: bad })).rejects.toMatchObject({
        name: "ZodError",
      });
      await expect(
        saveJobPosting(
          t.db,
          context(),
          { side: "staff", personId: null },
          { jobId, posting: bad, expectedVersion: 1 },
        ),
      ).rejects.toMatchObject({ name: "ZodError" });
    }

    expect(first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)))).toEqual(before);
    expect(await versionsOf(jobId)).toEqual([1]);
  });

  it("throws JobPostingVersionConflictError on an expectedVersion mismatch and writes nothing", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });

    await expect(
      saveJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        {
          jobId,
          posting: draft({ title: "stale" }),
          expectedVersion: 0,
        },
      ),
    ).rejects.toBeInstanceOf(JobPostingVersionConflictError);

    const row = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));
    expect(row.posting).toEqual(draft());
    expect(await versionsOf(jobId)).toEqual([1]);
  });

  it("serializes two concurrent saves — never a duplicate version (FOR UPDATE)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });

    const results = await Promise.allSettled([
      saveJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        {
          jobId,
          posting: draft({ title: "writer 1" }),
          expectedVersion: 1,
        },
      ),
      saveJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        {
          jobId,
          posting: draft({ title: "writer 2" }),
          expectedVersion: 1,
        },
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    // FOR UPDATE serializes: the loser sees the winner's version and conflicts.
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const rejection of rejected) {
      expect(rejection.reason).toBeInstanceOf(JobPostingVersionConflictError);
    }

    const versions = await versionsOf(jobId);
    expect(versions).toEqual(Array.from({ length: versions.length }, (_, i) => i + 1));
  });
});

describe("closed-seat guard on saveJobPosting", () => {
  async function seedSeat(jobId: string, state: "open" | "on_hold" | "filled" | "closed") {
    await t.db.insert(requisitions).values({ organizationId: organizationId, jobId, state });
  }

  /** Queued `rag:reindex_job` payload count for one job. */
  async function reindexCount(jobId: string): Promise<number> {
    const result = await t.db.execute(
      sql`SELECT p.payload FROM graphile_worker.jobs j
          JOIN graphile_worker._private_jobs p ON p.id = j.id
          WHERE j.task_identifier = 'rag:reindex_job'`,
    );
    return (result.rows as Array<{ payload: Record<string, unknown> }>).filter(
      (row) => row.payload.jobId === jobId,
    ).length;
  }

  it.each(["filled", "closed"] as const)(
    "a %s seat refuses the save with JobPostingRefusedError(job_closed) — no version row, no reindex enqueue",
    async (state) => {
      const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
      await seedSeat(jobId, state);
      const before = await reindexCount(jobId);

      await expect(
        saveJobPosting(
          t.db,
          context(),
          { side: "staff", personId: null },
          {
            jobId,
            posting: draft({ title: "Edit closed job" }),
            expectedVersion: 1,
          },
        ),
      ).rejects.toMatchObject({ name: "JobPostingRefusedError", reason: "job_closed" });

      const row = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));
      expect(row.posting).toEqual(draft());
      expect(await versionsOf(jobId)).toEqual([1]);
      expect(await reindexCount(jobId)).toBe(before);
    },
  );

  it.each(["open", "on_hold"] as const)("an %s seat stays writable", async (state) => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    await seedSeat(jobId, state);
    const saved = await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        posting: draft({ title: "Can write" }),
        expectedVersion: 1,
      },
    );
    expect(saved.version).toBe(2);
  });

  it("a job with no requisition row stays writable (Stage1 implicit seat, ADR-0089)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    const saved = await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        posting: draft({ title: "Implicit seat can write" }),
        expectedVersion: 1,
      },
    );
    expect(saved.version).toBe(2);
  });

  it("refuses a save when a converted hire makes an unpublished open seat read as closed, then allows it after republishing", async () => {
    // Seed the derivation-closed facts directly; job-board.integration.test.ts
    // covers the corresponding choke-point transition: published → converted hire →
    // unpublished, seat untouched (`open`).
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId: organizationId, jobId, state: "open" })
        .returning(),
    );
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
    await unpublishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );

    // The forged/bypassing save refuses — zero writes (no version row).
    await expect(
      saveJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        {
          jobId,
          posting: publishable({ title: "Edit closed job" }),
          expectedVersion: 1,
        },
      ),
    ).rejects.toMatchObject({ name: "JobPostingRefusedError", reason: "job_closed" });
    expect(await versionsOf(jobId)).toEqual([1]);

    // Publish is deliberately not gated because it is the derivation's only exit.
    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    const saved = await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        posting: publishable({ title: "Edit after reopening" }),
        expectedVersion: 1,
      },
    );
    expect(saved.version).toBe(2);
  });

  it("the guard runs before the version check — closed + stale version refuses with job_closed, not a conflict", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    await seedSeat(jobId, "closed");
    await expect(
      saveJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, posting: draft(), expectedVersion: 99 },
      ),
    ).rejects.toBeInstanceOf(JobPostingRefusedError);
  });
});

describe("publish / unpublish (statutory gate, ADR-0082)", () => {
  it("publishing a gate-incomplete posting throws JobPostingNotPublishableError naming the unmet item ids and writes nothing", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });

    const attempt = publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    await expect(attempt).rejects.toBeInstanceOf(JobPostingNotPublishableError);
    await expect(
      publishJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, expectedVersion: 1 },
      ),
    ).rejects.toMatchObject({
      unmetItems: [
        "wage",
        "job_location_code",
        "place_of_work",
        "place_of_work_change_scope",
        "work_scope_change",
        "contract_period",
        "probation",
        "working_hours",
        "social_insurance",
        "smoking_policy",
      ],
    });

    const row = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));
    expect(row.publishedAt).toBeNull();
    expect(await versionsOf(jobId)).toEqual([1]); // publish never appends versions
  });

  it("publishing a complete posting sets published_at; re-publishing is a no-op returning the same timestamp; unpublish clears it", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });

    const published = await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    expect(published.publishedAt).toBeInstanceOf(Date);
    expect(await versionsOf(jobId)).toEqual([1]);

    const again = await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    expect(again.publishedAt.getTime()).toBe(published.publishedAt.getTime());

    const unpublished = await unpublishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    expect(unpublished.publishedAt).toBeNull();
    const row = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));
    expect(row.publishedAt).toBeNull();
  });

  it("publish/unpublish verify the expectedVersion (stale token conflicts, no write)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });

    await expect(
      publishJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, expectedVersion: 0 },
      ),
    ).rejects.toBeInstanceOf(JobPostingVersionConflictError);
    expect(first(await t.db.select().from(jobs).where(eq(jobs.id, jobId))).publishedAt).toBeNull();

    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    await expect(
      unpublishJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, expectedVersion: 2 },
      ),
    ).rejects.toBeInstanceOf(JobPostingVersionConflictError);
    expect(
      first(await t.db.select().from(jobs).where(eq(jobs.id, jobId))).publishedAt,
    ).not.toBeNull();
  });

  it("saving a gate-breaking posting on a PUBLISHED row throws JobPostingNotPublishableError and writes nothing; the same posting saves fine on a draft", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );

    const gateBreaking = publishable({ baseSalary: undefined });
    await expect(
      saveJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, posting: gateBreaking, expectedVersion: 1 },
      ),
    ).rejects.toMatchObject({
      name: "JobPostingNotPublishableError",
      unmetItems: ["wage"],
    });
    const row = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));
    expect(row.posting).toEqual(canonicalizeJobLocations(publishable()));
    expect(await versionsOf(jobId)).toEqual([1]);

    // The identical document is a legitimate draft save.
    const other = await createJobPosting(t.db, context(), { posting: publishable() });
    await expect(
      saveJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        {
          jobId: other.jobId,
          posting: gateBreaking,
          expectedVersion: 1,
        },
      ),
    ).resolves.toEqual({ version: 2 });
  });
});

describe("deleteDraftJob — the duplicate's undo", () => {
  const staff = { side: "staff" as const, personId: null };
  const rowsOf = async (jobId: string) => ({
    job: (await t.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, jobId))).length,
    versions: (await versionsOf(jobId)).length,
    brief: (
      await t.db.select({ id: jobBriefs.id }).from(jobBriefs).where(eq(jobBriefs.jobId, jobId))
    ).length,
    outbox: (
      await t.db
        .select({ id: jobPublicationOutbox.id })
        .from(jobPublicationOutbox)
        .where(eq(jobPublicationOutbox.jobId, jobId))
    ).length,
  });

  it("deletes a never-published draft at its version with its versions and brief, and the outbox stays silent", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    await saveJobBrief(t.db, context(), {
      jobId,
      brief: { meetCriteria: "Three years of practice" },
    });
    expect(await rowsOf(jobId)).toEqual({ job: 1, versions: 1, brief: 1, outbox: 0 });

    await expect(
      deleteDraftJob(t.db, context(), staff, { jobId, expectedVersion: 1 }),
    ).resolves.toEqual({ deleted: true });
    expect(await rowsOf(jobId)).toEqual({ job: 0, versions: 0, brief: 0, outbox: 0 });
  });

  it("refuses a published posting with zero writes (draft_in_use)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    await publishJobPosting(t.db, context(), staff, { jobId, expectedVersion: 1 });
    const before = await rowsOf(jobId);
    await expect(
      deleteDraftJob(t.db, context(), staff, { jobId, expectedVersion: 1 }),
    ).rejects.toMatchObject({ name: "JobPostingRefusedError", reason: "draft_in_use" });
    expect(await rowsOf(jobId)).toEqual(before);
  });

  it("refuses a later version with zero writes (JobPostingVersionConflictError)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    await saveJobPosting(t.db, context(), staff, {
      jobId,
      posting: draft({ title: "edited" }),
      expectedVersion: 1,
    });
    await expect(
      deleteDraftJob(t.db, context(), staff, { jobId, expectedVersion: 1 }),
    ).rejects.toBeInstanceOf(JobPostingVersionConflictError);
    expect(await rowsOf(jobId)).toMatchObject({ job: 1, versions: 2 });
  });

  it("refuses a draft a candidacy names, and one an interest names, with zero writes", async () => {
    const withCandidacy = await createJobPosting(t.db, context(), { posting: draft() });
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Applicant User",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Applicant User" },
          } as CandidateProfile,
        })
        .returning(),
    );
    await openCandidacyForTest(t.db, { personId: person.id, jobId: withCandidacy.jobId });
    await expect(
      deleteDraftJob(t.db, context(), staff, { jobId: withCandidacy.jobId, expectedVersion: 1 }),
    ).rejects.toMatchObject({ reason: "draft_in_use" });
    expect(await rowsOf(withCandidacy.jobId)).toMatchObject({ job: 1 });

    const withInterest = await createJobPosting(t.db, context(), { posting: draft() });
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: new Date(),
      actorToken: crypto.randomUUID(),
      personToken: crypto.randomUUID(),
      jobId: withInterest.jobId,
      direction: "person_to_job",
      kind: "interested",
    });
    await expect(
      deleteDraftJob(t.db, context(), staff, { jobId: withInterest.jobId, expectedVersion: 1 }),
    ).rejects.toMatchObject({ reason: "draft_in_use" });
    expect(await rowsOf(withInterest.jobId)).toMatchObject({ job: 1 });
  });

  it("answers null for another organization's draft and writes nothing", async () => {
    const other = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    );
    const { jobId } = await createJobPosting(
      t.db,
      { organizationId: other.id },
      { posting: draft() },
    );
    await expect(
      deleteDraftJob(t.db, context(), staff, { jobId, expectedVersion: 1 }),
    ).resolves.toBeNull();
    expect(await rowsOf(jobId)).toMatchObject({ job: 1, versions: 1 });
  });
});

describe("organization scoping", () => {
  it("follows the owning organization by id on display reads without saving the posting", async () => {
    const hiringOrganization = {
      name: "Name supplied by staff",
      sameAs: "https://example.test",
      address: "1-1-1 Marunouchi, Tokyo",
    };
    const posting = publishable({ hiringOrganization, contact: { email: "team@example.test" } });
    const staff = { side: "staff", personId: null } as const;
    const { jobId } = await createJobPosting(t.db, context(), { posting });
    await publishJobPosting(t.db, context(), staff, { jobId, expectedVersion: 1 });
    const other = first(
      await t.db.insert(organizations).values({ name: "organization A" }).returning(),
    );
    const sibling = await createJobPosting(t.db, { organizationId: other.id }, { posting });
    await publishJobPosting(t.db, { organizationId: other.id }, staff, {
      jobId: sibling.jobId,
      expectedVersion: 1,
    });

    const snapshot = async () => ({
      job: await t.db.select().from(jobs).where(eq(jobs.id, jobId)),
      versions: await t.db.select().from(jobVersions).where(eq(jobVersions.jobId, jobId)),
      events: await t.db
        .select()
        .from(jobPublicationOutbox)
        .where(eq(jobPublicationOutbox.jobId, jobId))
        .orderBy(jobPublicationOutbox.id),
      queued: (await t.db.execute(sql`SELECT * FROM graphile_worker._private_jobs ORDER BY id`))
        .rows,
    });
    const before = await snapshot();
    await renameOrganization(t.db, context(), { name: "River Works" });
    const viewer = CANDIDATE_OR_ENGINE_VIEWER;
    const current = await getJobPosting(t.db, null, viewer, jobId, "current");
    expect(current?.posting).toEqual(
      canonicalizeJobLocations({
        ...posting,
        hiringOrganization: { ...hiringOrganization, name: "River Works" },
      }),
    );
    const batch = await getJobPostingsByIds(t.db, null, viewer, [jobId, sibling.jobId], "current");
    expect(batch.find((row) => row.jobId === jobId)).toEqual(current);
    expect(batch.find((row) => row.jobId === sibling.jobId)?.posting.hiringOrganization.name).toBe(
      "organization A",
    );

    const saved = await getJobPosting(t.db, context(), staff, jobId);
    expect(saved?.posting.hiringOrganization).toEqual(hiringOrganization);
    expect(await getJobPosting(t.db, null, viewer, jobId)).toEqual(saved);
    expect(await getJobPostingsByIds(t.db, null, viewer, [jobId])).toEqual([saved]);
    expect(before.versions.map((row) => row.posting)).toEqual([saved?.posting]);
    expect(await snapshot()).toEqual(before);
  });

  it("a context from another organization can neither read, list, save, publish, nor unpublish the posting", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const other = { organizationId: otherOrganizationId };

    expect(await getJobPosting(t.db, other, { side: "staff", personId: null }, jobId)).toBeNull();
    expect(await listJobPostings(t.db, other, { side: "staff", personId: null })).toEqual([]);

    await expect(
      saveJobPosting(
        t.db,
        other,
        { side: "staff", personId: null },
        { jobId, posting: draft(), expectedVersion: 1 },
      ),
    ).rejects.toThrow(/does not exist in the context's organization/);
    await expect(
      publishJobPosting(
        t.db,
        other,
        { side: "staff", personId: null },
        { jobId, expectedVersion: 1 },
      ),
    ).rejects.toThrow(/does not exist in the context's organization/);
    await expect(
      unpublishJobPosting(
        t.db,
        other,
        { side: "staff", personId: null },
        { jobId, expectedVersion: 1 },
      ),
    ).rejects.toThrow(/does not exist in the context's organization/);

    const row = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));
    expect(row.posting).toEqual(canonicalizeJobLocations(publishable()));
    expect(row.publishedAt).toBeNull();
    expect(await versionsOf(jobId)).toEqual([1]);
  });

  it("getJobPosting returns null for a job that never existed", async () => {
    expect(
      await getJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        "00000000-0000-0000-0000-000000000000",
      ),
    ).toBeNull();
  });
});

/**
 * The read returns the posting and the version of the SAME save. The race is
 * ordered: a save runs to its end but stays uncommitted, holding the version
 * table exclusively, and the read starts behind it; the save commits only once
 * the read is proven waiting. A read taking the posting and the version in
 * separate statements gets the posting from before the save and the version
 * from after it — a pair whose version check a stale save then passes. Each
 * posting's title names the version it was saved as.
 */
describe("getJobPosting returns the posting and version of one save", () => {
  const staff = { side: "staff", personId: null } as const;

  it("returns the committed save's pair, and a save built on it keeps that save's content", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft({ title: "v1" }) });
    const { outcome } = await behindUncommitted(
      t,
      async (tx) => {
        await saveJobPosting(tx, context(), staff, {
          jobId,
          posting: draft({ title: "v2" }),
          expectedVersion: 1,
        });
        await tx.execute(sql`LOCK TABLE job_versions IN ACCESS EXCLUSIVE MODE`);
      },
      (b) => getJobPosting(b, context(), staff, jobId),
    );
    if (outcome.error !== undefined) throw outcome.error;
    const read = outcome.value;
    expect({ title: read?.posting.title, version: read?.version }).toEqual({
      title: "v2",
      version: 2,
    });

    // The edit a caller builds from that pair passes the version check and
    // keeps what the save it raced wrote.
    await saveJobPosting(t.db, context(), staff, {
      jobId,
      posting: { ...(read?.posting ?? draft()), skills: ["TypeScript"] },
      expectedVersion: read?.version ?? 0,
    });
    const after = await getJobPosting(t.db, context(), staff, jobId);
    expect({
      title: after?.posting.title,
      skills: after?.posting.skills,
      version: after?.version,
    }).toEqual({ title: "v2", skills: ["TypeScript"], version: 3 });
  });

  it("a job with no version row reads as version 0", async () => {
    const { id } = first(
      await t.db
        .insert(jobs)
        .values({ organizationId, title: "v0", posting: draft({ title: "v0" }) })
        .returning(),
    );
    expect((await getJobPosting(t.db, context(), staff, id))?.version).toBe(0);
  });
});

describe("getJobFacts (ADR-0082)", () => {
  it("returns job highlights with summary, pay, remote work, employment type, location, occupations and publication status", async () => {
    const { jobId } = await createJobPosting(t.db, context(), {
      posting: publishable({
        remote: "hybrid",
        employmentType: "FULL_TIME",
        occupations: [{ id: "00000000-0000-4000-8000-000000000053", name: "Software Engineer" }],
      }),
    });
    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );

    expect(await getJobFacts(t.db, context(), { side: "staff", personId: null }, jobId)).toEqual({
      title: "Founding Engineer",
      summary: "Help build the AI-native talent marketplace.",
      baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
      remote: "hybrid",
      employmentType: "FULL_TIME",
      jobLocation: "JP-13",
      jobLocations: ["JP-13"],
      // The stored reference is the number alone; a face fills the name.
      occupations: [{ id: "00000000-0000-4000-8000-000000000053" }],
      published: true,
    });
  });

  it("a draft reads published: false; absent optional fields stay absent", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    const facts = await getJobFacts(t.db, context(), { side: "staff", personId: null }, jobId);
    expect(facts).toMatchObject({ title: "Founding Engineer", published: false });
    expect(facts?.baseSalary).toBeUndefined();
    expect(facts?.occupations).toBeUndefined();
  });

  it("returns the same null for nonexistent, cross-organization, and malformed ids", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;

    expect(
      await getJobFacts(
        t.db,
        { organizationId: otherOrganizationId },
        { side: "staff", personId: null },
        jobId,
      ),
    ).toBeNull();
    expect(
      await getJobFacts(
        t.db,
        context(),
        { side: "staff", personId: null },
        "00000000-0000-0000-0000-000000000000",
      ),
    ).toBeNull();
    expect(
      await getJobFacts(t.db, context(), { side: "staff", personId: null }, "garbage"),
    ).toBeNull();
  });

  it("a degraded stored document folds per field instead of throwing (lenient read)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    // Corrupt the stored document behind the choke point's back — the facts
    // read must degrade, never 500 (getJobPosting would throw here).
    await t.db
      .update(jobs)
      .set({
        posting: {
          description: "Still readable.",
          baseSalary: "Six million",
        } as unknown as JobPosting,
      })
      .where(eq(jobs.id, jobId));

    expect(await getJobFacts(t.db, context(), { side: "staff", personId: null }, jobId)).toEqual({
      title: "Founding Engineer",
      summary: "Still readable.",
      published: false,
    });
    await expect(
      getJobPosting(t.db, context(), { side: "staff", personId: null }, jobId),
    ).rejects.toThrow();
  });
});

describe("getJobPostingsByIds", () => {
  it("returns exactly the organization-visible requested ids in (updatedAt desc, id asc) order with the full record; unknown and cross-organization ids are silently omitted", async () => {
    // a: draft, saved once → version 2, oldest.
    const a = await createJobPosting(t.db, context(), { posting: draft({ title: "Job A" }) });
    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId: a.jobId,
        posting: draft({ title: "Job A v2" }),
        expectedVersion: 1,
      },
    );
    // b: published → version 1 (publish never appends versions).
    const b = await createJobPosting(t.db, context(), { posting: publishable({ title: "Job B" }) });
    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: b.jobId, expectedVersion: 1 },
    );
    // raw: no job_versions row at all → version 0.
    const raw = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organizationId,
          title: "Raw Job",
          posting: draft({ title: "Raw Job" }),
        })
        .returning(),
    );
    // b and raw share the exact same updated_at — the id ASC tiebreak
    // (ADR-0100's canonical order) decides between them; a is older.
    const tied = new Date(Date.UTC(2026, 1, 1));
    await t.db
      .update(jobs)
      .set({ updatedAt: new Date(Date.UTC(2026, 0, 1)) })
      .where(eq(jobs.id, a.jobId));
    await t.db.update(jobs).set({ updatedAt: tied }).where(eq(jobs.id, b.jobId));
    await t.db.update(jobs).set({ updatedAt: tied }).where(eq(jobs.id, raw.id));
    // Never-requested sibling; cross-organization twin; unknown id.
    const never = await createJobPosting(t.db, context(), { posting: draft({ title: "Never" }) });
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const foreign = await createJobPosting(
      t.db,
      { organizationId: otherOrganizationId },
      { posting: draft({ title: "Foreign" }) },
    );

    const records = await getJobPostingsByIds(t.db, context(), { side: "staff", personId: null }, [
      a.jobId,
      b.jobId,
      raw.id,
      foreign.jobId, // cross-organization → omitted
      "11111111-1111-4111-8111-111111111111", // unknown → omitted, indistinguishably
    ]);

    const tiedPair = [b.jobId, raw.id].sort((x, y) => (x < y ? -1 : 1));
    expect(records.map((record) => record.jobId)).toEqual([...tiedPair, a.jobId]);
    expect(records.map((record) => record.jobId)).not.toContain(never.jobId);

    const byId = new Map(records.map((record) => [record.jobId, record] as const));
    expect(byId.get(a.jobId)).toMatchObject({
      posting: draft({ title: "Job A v2" }),
      version: 2,
      publishedAt: null,
      organizationId: organizationId,
    });
    expect(byId.get(b.jobId)?.version).toBe(1);
    expect(byId.get(b.jobId)?.publishedAt).toBeInstanceOf(Date);
    expect(byId.get(raw.id)).toMatchObject({ posting: draft({ title: "Raw Job" }), version: 0 });
    for (const record of records) expect(record.updatedAt).toBeInstanceOf(Date);
  });

  it("includes drafts: a requested unpublished job comes back with publishedAt null", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });

    const records = await getJobPostingsByIds(t.db, context(), { side: "staff", personId: null }, [
      jobId,
    ]);

    expect(records.map((record) => record.jobId)).toEqual([jobId]);
    expect(records[0]?.publishedAt).toBeNull();
  });

  it("returns [] for [] without error", async () => {
    expect(
      await getJobPostingsByIds(t.db, context(), { side: "staff", personId: null }, []),
    ).toEqual([]);
  });

  it("rejects more than the id cap with RangeError; exactly the cap is accepted", async () => {
    const ids = Array.from({ length: JOB_POSTING_KEYED_FETCH_MAX_IDS + 1 }, () =>
      crypto.randomUUID(),
    );
    await expect(
      getJobPostingsByIds(t.db, context(), { side: "staff", personId: null }, ids),
    ).rejects.toBeInstanceOf(RangeError);
    expect(
      await getJobPostingsByIds(
        t.db,
        context(),
        { side: "staff", personId: null },
        ids.slice(0, JOB_POSTING_KEYED_FETCH_MAX_IDS),
      ),
    ).toEqual([]);
  });

  it("parses ONLY fetched rows: an invalid-posting row breaks the fetch only when requested (pushdown proof)", async () => {
    const valid = await createJobPosting(t.db, context(), { posting: draft() });
    const broken = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organizationId,
          title: "Broken row",
          posting: { broken: true } as never,
        })
        .returning(),
    );

    // Fetching around the broken row succeeds; a full-organization scan would parse it and throw on
    // EVERY call.
    expect(
      (
        await getJobPostingsByIds(t.db, context(), { side: "staff", personId: null }, [valid.jobId])
      ).map((record) => record.jobId),
    ).toEqual([valid.jobId]);
    // Fetching the broken row itself stays fail-loud.
    await expect(
      getJobPostingsByIds(t.db, context(), { side: "staff", personId: null }, [broken.id]),
    ).rejects.toMatchObject({
      name: "ZodError",
    });
  });
});

describe("listJobPostingSelectors", () => {
  it("returns exactly {jobId, title, publishedAt, updatedAt} in (updated_at DESC, id ASC) order, titles from the denormalized column", async () => {
    const published = await createJobPosting(t.db, context(), {
      posting: publishable({ title: "Published job" }),
    });
    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: published.jobId, expectedVersion: 1 },
    );
    const draftJob = await createJobPosting(t.db, context(), {
      posting: draft({ title: "Draft job" }),
    });
    await t.db
      .update(jobs)
      .set({ updatedAt: new Date(Date.UTC(2026, 0, 1)) })
      .where(eq(jobs.id, published.jobId));
    await t.db
      .update(jobs)
      .set({ updatedAt: new Date(Date.UTC(2026, 1, 1)) })
      .where(eq(jobs.id, draftJob.jobId));

    const selectors = await listJobPostingSelectors(t.db, context(), {
      side: "staff",
      personId: null,
    });

    // Exact shape: no `posting`, no `version` — plain columns only.
    expect(selectors.map((row) => Object.keys(row).sort())).toEqual([
      ["jobId", "publishedAt", "title", "updatedAt"],
      ["jobId", "publishedAt", "title", "updatedAt"],
    ]);
    // updated_at DESC: the draft (newer) precedes the published (older).
    expect(selectors.map((row) => row.jobId)).toEqual([draftJob.jobId, published.jobId]);
    expect(selectors[0]).toMatchObject({ title: "Draft job", publishedAt: null });
    expect(selectors[1]?.title).toBe("Published job");
    expect(selectors[1]?.publishedAt).toBeInstanceOf(Date);
    for (const row of selectors) expect(row.updatedAt).toBeInstanceOf(Date);
  });

  it("tiebreak: two postings sharing an identical updated_at return in id ASC order", async () => {
    const a = await createJobPosting(t.db, context(), { posting: draft({ title: "Job A" }) });
    const b = await createJobPosting(t.db, context(), { posting: draft({ title: "Job B" }) });
    const tied = new Date(Date.UTC(2026, 2, 1));
    await t.db.update(jobs).set({ updatedAt: tied }).where(eq(jobs.id, a.jobId));
    await t.db.update(jobs).set({ updatedAt: tied }).where(eq(jobs.id, b.jobId));

    const selectors = await listJobPostingSelectors(t.db, context(), {
      side: "staff",
      personId: null,
    });
    const tiedPair = [a.jobId, b.jobId].sort((x, y) => (x < y ? -1 : 1));
    expect(selectors.map((row) => row.jobId)).toEqual(tiedPair);
  });

  it("published filter: {published: true} → published only, {published: false} → drafts only, absent → both", async () => {
    const published = await createJobPosting(t.db, context(), {
      posting: publishable({ title: "Published" }),
    });
    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId: published.jobId, expectedVersion: 1 },
    );
    const draftJob = await createJobPosting(t.db, context(), {
      posting: draft({ title: "Draft job posting" }),
    });

    expect(
      (
        await listJobPostingSelectors(
          t.db,
          context(),
          { side: "staff", personId: null },
          { published: true },
        )
      ).map((row) => row.jobId),
    ).toEqual([published.jobId]);
    expect(
      (
        await listJobPostingSelectors(
          t.db,
          context(),
          { side: "staff", personId: null },
          { published: false },
        )
      ).map((row) => row.jobId),
    ).toEqual([draftJob.jobId]);
    expect(
      (await listJobPostingSelectors(t.db, context(), { side: "staff", personId: null }))
        .map((row) => row.jobId)
        .sort(),
    ).toEqual([published.jobId, draftJob.jobId].sort());
  });

  it("organization isolation: a mixed-organization seed returns only the context organization's rows; the other organization's context sees its own", async () => {
    const mine = await createJobPosting(t.db, context(), {
      posting: draft({ title: "Our job" }),
    });
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const foreign = await createJobPosting(
      t.db,
      { organizationId: otherOrganizationId },
      { posting: draft({ title: "External posting" }) },
    );

    expect(
      (await listJobPostingSelectors(t.db, context(), { side: "staff", personId: null })).map(
        (row) => row.jobId,
      ),
    ).toEqual([mine.jobId]);
    expect(
      (
        await listJobPostingSelectors(
          t.db,
          { organizationId: otherOrganizationId },
          { side: "staff", personId: null },
        )
      ).map((row) => row.jobId),
    ).toEqual([foreign.jobId]);
    const emptyOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization C" }).returning(),
    ).id;
    expect(
      await listJobPostingSelectors(
        t.db,
        { organizationId: emptyOrganizationId },
        { side: "staff", personId: null },
      ),
    ).toEqual([]);
  });

  it("JSONB-free proof: a schema-invalid posting document is still returned with its title (no ZodError) while listJobPostings over the same corpus throws", async () => {
    await createJobPosting(t.db, context(), { posting: draft({ title: "Valid job" }) });
    const broken = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organizationId,
          title: "Broken row",
          posting: { broken: true } as never,
        })
        .returning(),
    );

    // The selector read neither transfers nor parses the document — the
    // broken row comes back fine, title from the denormalized column.
    const selectors = await listJobPostingSelectors(t.db, context(), {
      side: "staff",
      personId: null,
    });
    expect(selectors.map((row) => row.title).sort()).toEqual(["Broken row", "Valid job"]);
    expect(selectors.find((row) => row.jobId === broken.id)?.title).toBe("Broken row");

    // The legacy full scan parses every row and fails loud on the same corpus.
    await expect(
      listJobPostings(t.db, context(), { side: "staff", personId: null }),
    ).rejects.toMatchObject({ name: "ZodError" });
  });
});

describe("same-transaction reindex enqueueing", () => {
  /** Queued `rag:reindex_job` payloads for one job, insertion-ordered. */
  async function reindexPayloads(jobId: string): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT p.payload FROM graphile_worker.jobs j
          JOIN graphile_worker._private_jobs p ON p.id = j.id
          WHERE j.task_identifier = 'rag:reindex_job'
          ORDER BY p.id`,
    );
    return (result.rows as Array<{ payload: Record<string, unknown> }>)
      .map((row) => row.payload)
      .filter((payload) => payload.jobId === jobId);
  }

  it("each committed create/save/publish/unpublish enqueues one ids-only rag:reindex_job row", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    expect(await reindexPayloads(jobId)).toHaveLength(1);

    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        posting: publishable({ title: "Founding Engineer (updated)" }),
        expectedVersion: 1,
      },
    );
    expect(await reindexPayloads(jobId)).toHaveLength(2);

    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 2 },
    );
    expect(await reindexPayloads(jobId)).toHaveLength(3);

    await unpublishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 2 },
    );
    const payloads = await reindexPayloads(jobId);
    expect(payloads).toHaveLength(4);
    for (const payload of payloads) {
      expect(payload).toEqual({ organizationId, jobId }); // Projection jobs carry identifiers only.
    }
  });

  it("a rolled-back write (version conflict) leaves ZERO new job rows", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    const before = (await reindexPayloads(jobId)).length;

    await expect(
      saveJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, posting: draft(), expectedVersion: 99 },
      ),
    ).rejects.toThrow(JobPostingVersionConflictError);
    await expect(
      publishJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, expectedVersion: 99 },
      ),
    ).rejects.toThrow(JobPostingVersionConflictError);

    expect((await reindexPayloads(jobId)).length).toBe(before);
  });
});

describe("same-transaction agent:job_fan enqueueing", () => {
  /** Pending `agent:job_fan` rows for one job (task, ids-only payload, key, retry budget). */
  async function jobFanRows(jobId: string): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT j.task_identifier AS task, p.payload, p.key, j.max_attempts
          FROM graphile_worker.jobs j
          JOIN graphile_worker._private_jobs p ON p.id = j.id
          WHERE j.task_identifier = 'agent:job_fan'
          ORDER BY p.id`,
    );
    return (result.rows as Array<{ payload: Record<string, unknown> }>).filter(
      (row) => row.payload.jobId === jobId,
    );
  }

  it("a fresh publish enqueues exactly one agent:job_fan row — ids-only payload, job-keyed, capped retries (AC2)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    expect(await jobFanRows(jobId)).toHaveLength(0); // create alone fans nothing (AC4)

    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    expect(await jobFanRows(jobId)).toEqual([
      {
        task: "agent:job_fan",
        payload: { organizationId, jobId },
        key: `agent:job_fan:${jobId}`,
        max_attempts: 3,
      },
    ]);
  });

  it("a no-op re-publish enqueues reindex but NO fan — publication must be a new fact (AC3)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    // Clear the fresh publish's pending fan so the assertion below cannot be
    // satisfied vacuously by the job_key fold (replace updates, never adds).
    await t.db.execute(
      sql`DELETE FROM graphile_worker._private_jobs WHERE key = ${`agent:job_fan:${jobId}`}`,
    );

    const before = (
      await t.db.execute(
        sql`SELECT count(*)::int AS count FROM graphile_worker.jobs WHERE task_identifier = 'rag:reindex_job'`,
      )
    ).rows[0] as { count: number };
    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    const after = (
      await t.db.execute(
        sql`SELECT count(*)::int AS count FROM graphile_worker.jobs WHERE task_identifier = 'rag:reindex_job'`,
      )
    ).rows[0] as { count: number };
    expect(after.count).toBe(before.count + 1); // reindex is convergent and still rides
    expect(await jobFanRows(jobId)).toHaveLength(0); // the fan does not
  });

  it("save and unpublish enqueue no fan (AC4)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, posting: publishable({ title: "Founding Engineer (updated)" }), expectedVersion: 1 },
    );
    expect(await jobFanRows(jobId)).toHaveLength(0);

    await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 2 },
    );
    await t.db.execute(
      sql`DELETE FROM graphile_worker._private_jobs WHERE key = ${`agent:job_fan:${jobId}`}`,
    );
    await unpublishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 2 },
    );
    expect(await jobFanRows(jobId)).toHaveLength(0);
  });

  it("a statutory refusal rolls back publication AND fan alike — zero-write (AC5)", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    await expect(
      publishJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, expectedVersion: 1 },
      ),
    ).rejects.toBeInstanceOf(JobPostingNotPublishableError);

    const [row] = await t.db
      .select({ publishedAt: jobs.publishedAt })
      .from(jobs)
      .where(eq(jobs.id, jobId));
    expect(row?.publishedAt).toBeNull();
    expect(await jobFanRows(jobId)).toHaveLength(0);
  });
});

describe("committed job postings", () => {
  const staff = { side: "staff", personId: null } as const;
  async function listen(run = oneAfterCommitHook<JobPostingCommit>()) {
    onTestFinished(restoreCommunityEdition);
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(jobPostingAfterCommitSlot, [run]);
    });
    return run.calls;
  }

  it("keeps one creation and two distinct publications after withdrawal and deletion", async () => {
    const calls = await listen();
    const posting = publishable();
    const { jobId } = await createJobPosting(t.db, context(), { posting });
    const original = { jobId, expectedVersion: 1 };
    await Promise.all([1, 2].map(() => publishJobPosting(t.db, context(), staff, original)));
    await saveJobPosting(t.db, context(), staff, { ...original, posting });
    const revised = { jobId, expectedVersion: 2 };
    await unpublishJobPosting(t.db, context(), staff, revised);
    await expect(publishJobPosting(t.db, context(), staff, original)).rejects.toBeInstanceOf(
      JobPostingVersionConflictError,
    );
    await publishJobPosting(t.db, context(), staff, revised);
    await publishJobPosting(t.db, context(), staff, revised);
    await unpublishJobPosting(t.db, context(), staff, revised);
    await deleteDraftJob(t.db, context(), staff, revised);
    expect(await versionsOf(jobId)).toEqual([]);
    expect(calls).toEqual(
      ["created", "published", "published"].map((event, index) => ({
        event,
        jobId,
        organizationId,
        personId: null,
        source: null,
        operation: null,
        writtenAt: expect.stringMatching(/T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
        transactionId: expect.stringMatching(/^\d+$/),
        ...(event === "published" && {
          jobPublication: index === 1 ? "first" : "later",
          organizationPublication: index === 1 ? "first" : "later",
        }),
      })),
    );
    expect(new Set(calls.map((f) => f.transactionId)).size).toBe(3);
  });

  it("ties concurrent publications in one organization to the two staff writers", async () => {
    const calls = await listen();
    function begin() {
      const operation = {};
      return { source: "ui" as const, operation };
    }
    const pairs = await Promise.all(
      ["A", "B"].map(async (name) => {
        const { id: personId } = first(
          await t.db
            .insert(persons)
            .values({
              name,
              resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
            })
            .returning(),
        );
        await t.db.insert(orgMemberships).values({ organizationId, personId, role: "member" });
        const { jobId } = await createJobPosting(t.db, context(), {
          posting: publishable(),
          personId,
          ...begin(),
        });
        return { jobId, personId };
      }),
    );
    await Promise.all(
      pairs.map(({ jobId, personId }) =>
        publishJobPosting(
          t.db,
          context(),
          { side: "staff", personId },
          { jobId, expectedVersion: 1, ...begin() },
        ),
      ),
    );
    const published = calls.filter((f) => f.event === "published");
    expect(
      calls
        .filter((f) => f.event === "created")
        .map((f) => f.jobId)
        .sort(),
    ).toEqual(pairs.map((p) => p.jobId).sort());
    expect(published).toHaveLength(2);
    for (const pair of pairs)
      expect(published).toContainEqual(expect.objectContaining({ ...pair, organizationId }));
    expect(new Set(published.map((f) => BigInt(f.transactionId))).size).toBe(2);

    // Neither a new version nor a different staff member is needed for another publication.
    const { jobId, personId } = first(pairs);
    const viewer = { side: "staff", personId } as const;
    const original = { jobId, expectedVersion: 1 };
    await unpublishJobPosting(t.db, context(), viewer, original);
    await publishJobPosting(t.db, context(), viewer, { ...original, ...begin() });
    const repeats = calls.filter((f) => f.jobId === jobId && f.event === "published");
    expect(repeats).toHaveLength(2);
    expect(repeats[0]?.transactionId).not.toBe(repeats[1]?.transactionId);
  });

  it("keeps the first publication of an edited draft through edits, republication and deletion", async () => {
    const calls = await listen();
    const posting = publishable();
    const { jobId } = await createJobPosting(t.db, context(), { posting });
    await saveJobPosting(t.db, context(), staff, { jobId, expectedVersion: 1, posting });
    const { publishedAt } = await publishJobPosting(t.db, context(), staff, {
      jobId,
      expectedVersion: 2,
    });
    const recorded = { job: publishedAt, at: publishedAt, jobId };
    expect(await firstPublications(jobId)).toEqual(recorded);

    await saveJobPosting(t.db, context(), staff, { jobId, expectedVersion: 2, posting });
    const revised = { jobId, expectedVersion: 3 };
    await unpublishJobPosting(t.db, context(), staff, revised);
    expect(await firstPublications(jobId)).toEqual(recorded);
    const again = await publishJobPosting(t.db, context(), staff, revised);
    expect(again.publishedAt).not.toEqual(publishedAt);
    expect(await firstPublications(jobId)).toEqual(recorded);

    // The organization's fact outlives the job that made it.
    await unpublishJobPosting(t.db, context(), staff, revised);
    await deleteDraftJob(t.db, context(), staff, revised);
    expect(await firstPublications(jobId)).toEqual({ ...recorded, job: null });
    const next = await createJobPosting(t.db, context(), { posting });
    await publishJobPosting(t.db, context(), staff, { jobId: next.jobId, expectedVersion: 1 });
    expect(
      calls
        .filter((c) => c.event === "published")
        .map((c) => [c.jobPublication, c.organizationPublication]),
    ).toEqual([
      ["first", "first"],
      ["later", "later"],
      ["first", "later"],
    ]);
  });

  it("answers unknown for an organization or a job older than the record", async () => {
    const calls = await listen();
    const posting = publishable();
    await t.db.update(organizations).set({ publicationHistoryKnown: false });
    const recent = await createJobPosting(t.db, context(), { posting });
    await publishJobPosting(t.db, context(), staff, { jobId: recent.jobId, expectedVersion: 1 });
    const { jobId } = await createJobPosting(t.db, context(), { posting });
    await t.db.update(jobs).set({ publicationHistoryKnown: false }).where(eq(jobs.id, jobId));
    const old = { jobId, expectedVersion: 1 };
    await publishJobPosting(t.db, context(), staff, old);
    await unpublishJobPosting(t.db, context(), staff, old);
    await publishJobPosting(t.db, context(), staff, old);
    expect(
      calls
        .filter((c) => c.event === "published")
        .map((c) => [c.jobPublication, c.organizationPublication]),
    ).toEqual([
      ["first", "unknown"],
      ["unknown", "unknown"],
      ["unknown", "unknown"],
    ]);
  });

  it.each(["commits", "rolls back"])(
    "gives the organization one first publication when the holder of an overlapping one %s",
    async (ending) => {
      const calls = await listen();
      const [held, waiting] = await Promise.all(
        [1, 2].map(() => createJobPosting(t.db, context(), { posting: publishable() })),
      );
      if (held === undefined || waiting === undefined) throw new Error("two drafts expected");
      await pair(t, async (a, b, blocked, hold, running) => {
        let written = false;
        const holder = observe(
          running,
          withTransaction(a, async (tx) => {
            const widened: AnyDb = tx;
            await publishJobPosting(widened, context(), staff, {
              jobId: held.jobId,
              expectedVersion: 1,
            });
            written = true;
            await hold.wait();
            if (ending === "rolls back") throw new Error("holder rolled back");
          }),
        );
        await until(async () => written);
        const waiter = observe(
          running,
          publishJobPosting(b, context(), staff, { jobId: waiting.jobId, expectedVersion: 1 }),
        );
        await blocked();
        hold.release();
        expect((await holder).error === undefined).toBe(ending === "commits");
        expect((await waiter).error).toBeUndefined();
      });
      const winner = ending === "commits" ? held.jobId : waiting.jobId;
      const recorded = await firstPublications(winner);
      expect(recorded.job).not.toBeNull();
      expect(recorded).toEqual({ job: recorded.at, at: recorded.at, jobId: winner });
      expect(calls.filter((c) => c.event === "published")).toMatchObject([
        {
          jobId: waiting.jobId,
          jobPublication: "first",
          organizationPublication: ending === "commits" ? "later" : "first",
        },
      ]);
    },
  );

  it("announces neither a released savepoint nor a refusal", async () => {
    const calls = await listen();
    await expect(
      withTransaction(t.db, async (tx) => {
        const widened: AnyDb = tx;
        const { jobId } = await createJobPosting(widened, context(), { posting: publishable() });
        await publishJobPosting(widened, context(), staff, { jobId, expectedVersion: 1 });
        throw new Error("outer rollback");
      }),
    ).rejects.toThrow("outer rollback");
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    await expect(
      publishJobPosting(t.db, context(), staff, { jobId, expectedVersion: 1 }),
    ).rejects.toBeInstanceOf(JobPostingNotPublishableError);
    await expect(
      publishJobPosting(t.db, context(), staff, { jobId, expectedVersion: 2 }),
    ).rejects.toBeInstanceOf(JobPostingVersionConflictError);
    expect(await firstPublications(jobId)).toEqual({ job: null, at: null, jobId: null });
    expect(calls).toMatchObject([{ event: "created", jobId }]);
  });

  it("does not delay actor notifications or log hook payloads", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => {
      log.mockRestore();
    });
    const calls: JobPostingCommit[] = [];
    await listen({
      id: "test",
      calls,
      run: async (fact) => {
        calls.push(fact);
        if (fact.event === "created") throw new Error("private data");
        return new Promise<void>(() => {});
      },
    });
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    const actorToken = crypto.randomUUID();
    const result = await publishJobPosting(t.db, context(), staff, {
      jobId,
      expectedVersion: 1,
      actorToken,
    });
    expect(result.notifications.map((r) => r.status)).toEqual(["published"]);
    await publishJobPublishedNotifications(t.db, context(), { jobId, actorToken });
    expect(calls).toMatchObject([{ event: "created" }, { event: "published" }]);
    expect(log.mock.calls).toEqual([["Job posting after-commit hook failed"]]);
  });
});

describe("job_published fire point", () => {
  const publishedRows = () =>
    t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.kind, "job_published"));

  it("a fresh publish with actorToken publishes one job_published delivery to the actor and a no-op re-publish emits nothing", async () => {
    const actorToken = crypto.randomUUID();
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    const result = await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        expectedVersion: 1,
        actorToken,
      },
    );
    expect(result.notificationsPublished).toBe(true);
    expect(result.notifications.map((r) => r.status)).toEqual(["published"]);

    const deliveries = await publishedRows();
    expect(deliveries).toHaveLength(1);
    expect(first(deliveries).recipientToken).toBe(actorToken);
    expect(first(deliveries).addressedTo).toBe("staff");
    expect(first(deliveries).subjectKind).toBe("job");
    expect(first(deliveries).subjectRef).toBe(jobId);
    expect(first(deliveries).dedupeKey).toBe(
      `job_published:${jobId}:${result.publishedAt.toISOString()}`,
    );

    const again = await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        expectedVersion: 1,
        actorToken,
      },
    );
    expect(again.notifications).toEqual([]);
    expect(await publishedRows()).toHaveLength(1);

    // The exported re-publish path deduplicates against the same instant.
    const reissued = await publishJobPublishedNotifications(t.db, context(), {
      jobId,
      actorToken,
    });
    expect(reissued.map((r) => r.status)).toEqual(["deduplicated"]);
    expect(await publishedRows()).toHaveLength(1);
  });

  it("an actor-less publish emits NO event (existing-caller behavior unchanged); a draft re-publishes nothing", async () => {
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    const result = await publishJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    expect(result.notifications).toEqual([]);
    expect(result.notificationsPublished).toBe(true);
    expect(await publishedRows()).toHaveLength(0);

    const draftJob = await createJobPosting(t.db, context(), {
      posting: publishable({ title: "Draft Role" }),
    });
    expect(
      await publishJobPublishedNotifications(t.db, context(), {
        jobId: draftJob.jobId,
        actorToken: crypto.randomUUID(),
      }),
    ).toEqual([]);
  });

  it("a channel failure flags notificationsPublished:false with the publication standing, and the re-publish recovers", async () => {
    const actorToken = crypto.randomUUID();
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    const broken = {
      name: "in_app" as const,
      async deliver() {
        throw new Error("channel down");
      },
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await publishJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, expectedVersion: 1, actorToken },
        [broken],
      );
      // Row-first: the publication committed, only the notify step failed.
      expect(result.publishedAt).toBeInstanceOf(Date);
      expect(result.notificationsPublished).toBe(false);
      expect(await publishedRows()).toHaveLength(0);

      const reissued = await publishJobPublishedNotifications(t.db, context(), {
        jobId,
        actorToken,
      });
      expect(reissued.map((r) => r.status)).toEqual(["published"]);
      expect(await publishedRows()).toHaveLength(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("requirements_unmet lapse hook in saveJobPosting (ADR-0137)", () => {
  async function seedDeclinedJob() {
    const { jobId } = await createJobPosting(t.db, context(), { posting: draft() });
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Decline target",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Decline target" } },
        })
        .returning(),
    );
    const decline = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId: person.id,
        seat: { kind: "job", jobId },
        kind: "requirements_unmet",
      }),
    );
    return { jobId, declineId: decline.id };
  }

  async function declineRow(id: string) {
    return first(await t.db.select().from(matchDeclines).where(eq(matchDeclines.id, id)));
  }

  it("AC-9: re-saving the SAME occupation numbers — with a name in another language, then with none, over a pre-strip posting that still carried a name — never lapses; a different number does", async () => {
    const SRE = "00000000-0000-4000-8000-00000000005e";
    const OPS = "00000000-0000-4000-8000-00000000009d";
    const { jobId, declineId } = await seedDeclinedJob();
    // A pre-strip posting: the stored reference still carries a writer's name.
    await t.db
      .update(jobs)
      .set({ posting: draft({ occupations: [{ id: SRE, name: "SRE" }] }) })
      .where(eq(jobs.id, jobId));
    const save = (posting: JobPosting, expectedVersion: number) =>
      saveJobPosting(
        t.db,
        context(),
        { side: "staff", personId: null },
        { jobId, posting, expectedVersion },
      );
    await save(draft({ occupations: [{ id: SRE, name: "Site Reliability Engineer" }] }), 1);
    expect((await declineRow(declineId)).lapsedAt).toBeNull();
    await save(draft({ occupations: [{ id: SRE }] }), 2);
    expect((await declineRow(declineId)).lapsedAt).toBeNull();
    await save(draft({ occupations: [{ id: OPS }] }), 3);
    const row = await declineRow(declineId);
    expect(row.lapsedAt).toBeInstanceOf(Date);
    expect(row.lapseCause).toBe("job_changed");
  });

  it("a matching-relevant save (requirements/terms) lapses this job's requirements_unmet with cause job_changed", async () => {
    const { jobId, declineId } = await seedDeclinedJob();
    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        posting: draft({ skills: ["Rust"] }),
        expectedVersion: 1,
      },
    );
    const row = await declineRow(declineId);
    expect(row.lapsedAt).toBeInstanceOf(Date);
    expect(row.lapseCause).toBe("job_changed");
  });

  it("a title/description-only save does not lapse (prose stays out of the projection)", async () => {
    const { jobId, declineId } = await seedDeclinedJob();
    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        posting: draft({ title: "Renamed Role", description: "Fresh prose, same demands." }),
        expectedVersion: 1,
      },
    );
    expect((await declineRow(declineId)).lapsedAt).toBeNull();
  });
});

describe("listPublishedJobIdsForOrganizations (company-keyed published ids)", () => {
  /** Raw row: publication is the only fact under test, so no statutory gate. */
  async function seedRow(organization: string, publishedAt: Date | null): Promise<string> {
    return first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organization,
          title: "Row",
          posting: draft({ title: "Row" }),
          publishedAt,
        })
        .returning(),
    ).id;
  }

  it("returns only the named organizations' PUBLISHED postings, newest first (publishedAt desc, id desc), LIMIT in SQL", async () => {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const strangerId = first(
      await t.db.insert(organizations).values({ name: "organization C" }).returning(),
    ).id;
    const older = await seedRow(organizationId, new Date(Date.UTC(2026, 0, 1)));
    const newer = await seedRow(organizationId, new Date(Date.UTC(2026, 1, 1)));
    await seedRow(organizationId, null); // draft → never
    const tied = new Date(Date.UTC(2026, 2, 1));
    const tiedPair = [
      await seedRow(otherOrganizationId, tied),
      await seedRow(otherOrganizationId, tied),
    ]
      .sort()
      .reverse(); // id DESC on the tie
    await seedRow(strangerId, new Date(Date.UTC(2026, 3, 1))); // not asked for → never

    const rows = await listPublishedJobIdsForOrganizations(t.db, {
      organizationIds: [organizationId, otherOrganizationId],
      limit: 10,
    });

    expect(rows).toEqual([
      { jobId: tiedPair[0], organizationId: otherOrganizationId },
      { jobId: tiedPair[1], organizationId: otherOrganizationId },
      { jobId: newer, organizationId },
      { jobId: older, organizationId },
    ]);
    expect(
      await listPublishedJobIdsForOrganizations(t.db, {
        organizationIds: [organizationId, otherOrganizationId],
        limit: 3,
      }),
    ).toHaveLength(3);
  });

  it("[] reads nothing; over the search cap or a non-positive limit refuses with RangeError before any read", async () => {
    const poisoned = new Proxy(
      {},
      {
        get() {
          throw new Error("the guard must not touch the database");
        },
      },
    ) as Parameters<typeof listPublishedJobIdsForOrganizations>[0];
    expect(
      await listPublishedJobIdsForOrganizations(poisoned, { organizationIds: [], limit: 5 }),
    ).toEqual([]);
    const overCap = Array.from({ length: ORGANIZATION_SEARCH_MAX_LIMIT + 1 }, () =>
      crypto.randomUUID(),
    );
    await expect(
      listPublishedJobIdsForOrganizations(poisoned, { organizationIds: overCap, limit: 5 }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      listPublishedJobIdsForOrganizations(poisoned, {
        organizationIds: [organizationId],
        limit: 0,
      }),
    ).rejects.toBeInstanceOf(RangeError);
    // Exactly the cap is accepted.
    expect(
      await listPublishedJobIdsForOrganizations(t.db, {
        organizationIds: overCap.slice(0, ORGANIZATION_SEARCH_MAX_LIMIT),
        limit: 5,
      }),
    ).toEqual([]);
  });
});

describe("occupation references are stored by number alone", () => {
  const SRE = "00000000-0000-4000-8000-00000000005e";
  const OPS = "00000000-0000-4000-8000-00000000009d";
  const storedPostingOf = async (jobId: string) =>
    first(await t.db.select({ posting: jobs.posting }).from(jobs).where(eq(jobs.id, jobId)))
      .posting;

  it("createJobPosting and saveJobPosting drop the names and keep the numbers in order; an absent list stays absent", async () => {
    const { jobId } = await createJobPosting(t.db, context(), {
      posting: draft({
        occupations: [
          { id: SRE, name: "SRE" },
          { id: OPS, name: "IT Operations" },
        ],
      }),
    });
    expect((await storedPostingOf(jobId)).occupations).toEqual([{ id: SRE }, { id: OPS }]);

    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        jobId,
        posting: draft({ occupations: [{ id: OPS, name: "x" }, { id: SRE }] }),
        expectedVersion: 1,
      },
    );
    expect((await storedPostingOf(jobId)).occupations).toEqual([{ id: OPS }, { id: SRE }]);

    await saveJobPosting(
      t.db,
      context(),
      { side: "staff", personId: null },
      { jobId, posting: draft(), expectedVersion: 2 },
    );
    expect("occupations" in (await storedPostingOf(jobId))).toBe(false);

    // The version history holds the same documents: every version stored the numbers alone.
    const history = await t.db
      .select({ version: jobVersions.version, posting: jobVersions.posting })
      .from(jobVersions)
      .where(eq(jobVersions.jobId, jobId))
      .orderBy(asc(jobVersions.version));
    expect(history.map((row) => row.posting.occupations)).toEqual([
      [{ id: SRE }, { id: OPS }],
      [{ id: OPS }, { id: SRE }],
      undefined,
    ]);
  });
});

describe("the posting chokes refuse an occupation number that names no row", () => {
  const SRE = "00000000-0000-4000-8000-00000000005e";
  const GHOST = "00000000-0000-4000-8000-00000000c0de";
  const staff = { side: "staff" as const, personId: null };
  const storedOccupationsOf = async (jobId: string) =>
    first(await t.db.select({ posting: jobs.posting }).from(jobs).where(eq(jobs.id, jobId))).posting
      .occupations;

  it("AC4 — createJobPosting inserts no job and saveJobPosting advances no version; the error names the numbers", async () => {
    const error = await createJobPosting(t.db, context(), {
      posting: draft({ occupations: [{ id: SRE }, { id: GHOST, name: "Ghost" }] }),
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(OccupationUnknownError);
    expect((error as OccupationUnknownError).ids).toEqual([GHOST]);
    expect(await t.db.select().from(jobs)).toHaveLength(0);

    const { jobId } = await createJobPosting(t.db, context(), {
      posting: draft({ occupations: [{ id: SRE }] }),
    });
    await expect(
      saveJobPosting(t.db, context(), staff, {
        jobId,
        posting: draft({ occupations: [{ id: GHOST }] }),
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(OccupationUnknownError);
    expect(await versionsOf(jobId)).toEqual([1]);
    expect(await storedOccupationsOf(jobId)).toEqual([{ id: SRE }]);
  });

  it("AC6 — a version conflict wins over an unknown number, and on a published posting the row check speaks before the statutory gate", async () => {
    const { jobId } = await createJobPosting(t.db, context(), {
      posting: publishable({ occupations: [{ id: SRE }] }),
    });
    await expect(
      saveJobPosting(t.db, context(), staff, {
        jobId,
        posting: draft({ occupations: [{ id: GHOST }] }),
        expectedVersion: 5,
      }),
    ).rejects.toBeInstanceOf(JobPostingVersionConflictError);

    await publishJobPosting(t.db, context(), staff, { jobId, expectedVersion: 1 });
    // A draft document breaks the statutory gate; with an unknown number on
    // board the answer is "no such occupation", not "unpublish first".
    await expect(
      saveJobPosting(t.db, context(), staff, {
        jobId,
        posting: draft({ occupations: [{ id: GHOST }] }),
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(OccupationUnknownError);
    await expect(
      saveJobPosting(t.db, context(), staff, {
        jobId,
        posting: draft({ occupations: [{ id: SRE }] }),
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(JobPostingNotPublishableError);
    expect(await versionsOf(jobId)).toEqual([1]);
  });
});

describe("the owner of a job", () => {
  async function seedStaff(name: string, role: "admin" | "member" | "evaluator" | null) {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
        .returning(),
    );
    if (role !== null) {
      await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
    }
    return person.id;
  }

  const reindexJobCount = async () =>
    Number(
      first(
        (
          await t.db.execute(
            sql`SELECT count(*) AS count FROM graphile_worker.jobs WHERE task_identifier = 'rag:reindex_job'`,
          )
        ).rows as { count: string }[],
      ).count,
    );

  const publish = (jobId: string, personId: string | null) =>
    publishJobPosting(t.db, context(), { side: "staff", personId }, { jobId, expectedVersion: 1 });

  it("createJobPosting seats the given owner with the job and seats nobody without one", async () => {
    const member = await seedStaff("mio", "member");
    const owned = await createJobPosting(t.db, context(), {
      posting: draft(),
      ownerPersonId: member,
    });
    expect(await getJobPeople(t.db, context(), owned.jobId)).toEqual({
      owners: [{ personId: member, name: "mio" }],
      interviewers: [],
    });

    // `personId` names the origin of the write and seats nobody.
    await createJobPosting(t.db, context(), { posting: draft(), personId: member });
    await createJobPosting(t.db, context(), { posting: draft(), ownerPersonId: null });
    const rows = await t.db.select({ jobId: jobStaffAssignments.jobId }).from(jobStaffAssignments);
    expect(rows).toEqual([{ jobId: owned.jobId }]);
  });

  it.each([
    ["a person who is not on the team", null, "not_org_member"],
    ["an evaluator", "evaluator", "not_full_staff"],
  ] as const)(
    "createJobPosting refuses %s as owner and writes nothing",
    async (_, role, reason) => {
      const person = await seedStaff("rin", role);
      const queued = await reindexJobCount();
      const refusal = await createJobPosting(t.db, context(), {
        posting: draft(),
        ownerPersonId: person,
      }).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(JobStaffRefusedError);
      expect((refusal as JobStaffRefusedError).reason).toBe(reason);
      expect(await t.db.select().from(jobs)).toEqual([]);
      expect(await t.db.select().from(jobVersions)).toEqual([]);
      expect(await t.db.select().from(jobStaffAssignments)).toEqual([]);
      expect(await reindexJobCount()).toBe(queued);
    },
  );

  it("a member who publishes a job with nobody on it becomes its owner", async () => {
    const member = await seedStaff("mio", "member");
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    const { publishedAt } = await publish(jobId, member);
    expect(publishedAt).toBeInstanceOf(Date);
    expect(await getJobPeople(t.db, context(), jobId)).toEqual({
      owners: [{ personId: member, name: "mio" }],
      interviewers: [],
    });
  });

  it("publishing keeps the rows of a job that has any assignment", async () => {
    const member = await seedStaff("mio", "member");
    const interviewer = await seedStaff("aoi", "member");
    const { jobId } = await createJobPosting(t.db, context(), { posting: publishable() });
    // An interviewer alone: written directly, because the choke requires an owner.
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId, jobId, personId: interviewer, role: "interviewer" });
    await publish(jobId, member);
    expect(await getJobPeople(t.db, context(), jobId)).toEqual({
      owners: [],
      interviewers: [{ personId: interviewer, name: "aoi" }],
    });
  });

  it("publishing seats nobody on a job kept to its assignees, without a person, as an evaluator, or when already published", async () => {
    const admin = await seedStaff("kai", "admin");
    const evaluator = await seedStaff("rin", "evaluator");
    const create = async () =>
      (await createJobPosting(t.db, context(), { posting: publishable() })).jobId;

    // Kept to its assignees with nobody on it: only an administrator still sees it.
    const confidential = await create();
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, confidential));
    const unbound = await create();
    const byEvaluator = await create();
    // Published first by nobody, then again by a person: the second call changes nothing.
    const alreadyLive = await create();
    await publish(alreadyLive, null);

    for (const [jobId, personId] of [
      [confidential, admin],
      [unbound, null],
      [byEvaluator, evaluator],
      [alreadyLive, admin],
    ] as const) {
      await publish(jobId, personId);
    }
    expect(await t.db.select().from(jobStaffAssignments)).toEqual([]);
    const live = await t.db.select({ publishedAt: jobs.publishedAt }).from(jobs);
    expect(live.every((job) => job.publishedAt !== null)).toBe(true);
    expect(live).toHaveLength(4);
  });
});
