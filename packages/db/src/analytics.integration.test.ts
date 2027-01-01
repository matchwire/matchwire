import type { CandidateProfile } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { staffRecordViewer } from "./person-record-visibility";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmployerActivitySummary, listJobFunnelSummaries } from "./analytics";
import { transitionCandidacy } from "./candidacies";
import { deletePerson } from "./delete-person";
import { recordImpressions, recordShownImpressions } from "./impressions";
import { recordInterest } from "./interests";
import { confirmInterviewSlot, proposeInterviewSlot } from "./interview-slots";
import { listJobPipelineSummaries } from "./pipeline";
import {
  erasedSelectionCounts,
  interests,
  orgMemberships,
  availabilitySignals,
  jobs,
  matchOutcomes,
  organizations,
  persons,
} from "./schema";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage of the employer analytics read models per ADR-0056.
 * Assertions are scoped to this suite's seed identities, and organization-scoping
 * tests seed an adversarial second organization.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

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
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

async function seedPerson(overrides: { name?: string } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        resume: resume as CandidateProfile,
      })
      .returning(),
  );
}

async function seedJob(overrides: { organizationId?: string; title?: string } = {}) {
  const owner = overrides.organizationId ?? organizationId;
  const title = overrides.title ?? "Founding Engineer";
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

async function seedImpression(
  ctx: { organizationId: string },
  input: { viewerToken: string; jobId: string; surface?: string; occurredAt?: Date },
) {
  await recordImpressions(t.db, ctx, [
    {
      viewerToken: input.viewerToken,
      itemKind: "job",
      itemRef: input.jobId,
      surface: input.surface ?? "match",
      rank: 0,
      setHash: "test-set",
      rankerVersion: "test-ranker",
      provenance: "observed",
      occurredAt: input.occurredAt ?? new Date(),
    },
  ]);
}

async function seedOutcome(
  ctx: { organizationId: string },
  input: { personToken: string; jobId: string; kind: string; occurredAt?: Date },
) {
  await t.db.insert(matchOutcomes).values({
    organizationId: ctx.organizationId,
    provenance: "provided",
    occurredAt: input.occurredAt ?? new Date(),
    personToken: input.personToken,
    jobId: input.jobId,
    kind: input.kind,
  });
}

async function countRows(table: "impressions" | "notification_deliveries"): Promise<number> {
  const result = await t.db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table}`));
  return (result.rows[0] as { n: number }).n;
}

describe("getEmployerActivitySummary", () => {
  it("counts only own-organization rows and zero-fills both windows when empty", async () => {
    // Adversarial second-organization seed: everything the summary aggregates.
    const foreignPerson = await seedPerson({ name: "Foreign" });
    const foreignJob = await seedJob({ organizationId: otherOrganizationId, title: "Foreign Job" });
    await seedImpression(otherContext(), {
      viewerToken: foreignPerson.subjectToken,
      jobId: foreignJob.id,
    });
    await recordInterest(t.db, otherContext(), {
      actorToken: foreignPerson.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: foreignPerson.subjectToken,
      jobId: foreignJob.id,
    });
    await openCandidacyForTest(t.db, { personId: foreignPerson.id, jobId: foreignJob.id });
    await seedOutcome(otherContext(), {
      personToken: foreignPerson.subjectToken,
      jobId: foreignJob.id,
      kind: "hired",
    });

    const summary = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });
    const emptyWindow = {
      impressions: { total: 0, bySurface: {} },
      interestsReceived: 0,
      interestsSent: 0,
      applications: 0,
      outcomes: { mutual_interest: 0, agreed: 0, hired: 0, withdrawn: 0, declined: 0 },
    };
    expect(summary).toEqual({ total: emptyWindow, last30d: emptyWindow });
  });

  it("job impressions count for the POSTING's employer even when a foreign reader logged them", async () => {
    // Job exposures belong to the posting's owner. Candidates can browse without joining an
    // organization.
    const candidate = await seedPerson({ name: "Cross-org Reader" });
    const mine = await seedJob({ title: "Mine" });
    const theirs = await seedJob({ organizationId: otherOrganizationId, title: "Theirs" });

    // One page can contain jobs from both employers.
    await seedImpression(otherContext(), {
      viewerToken: candidate.subjectToken,
      jobId: mine.id,
      surface: "search",
    });
    await seedImpression(otherContext(), {
      viewerToken: candidate.subjectToken,
      jobId: theirs.id,
      surface: "search",
    });
    // A PERSON row under B stays with B: the viewer of a person is always an
    // employer, so the reader IS the owner there. It must not
    // leak into A's counts on either side of the join.
    await recordImpressions(t.db, otherContext(), [
      {
        viewerToken: crypto.randomUUID(),
        itemKind: "person",
        itemRef: candidate.subjectToken,
        surface: "scout",
        rank: 0,
        setHash: "b".repeat(64),
        rankerVersion: "match:content-rrf:1",
        provenance: "observed",
        occurredAt: new Date(),
      },
    ]);

    const mineSummary = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });
    expect(mineSummary.total.impressions).toEqual({ total: 1, bySurface: { search: 1 } });
    expect(mineSummary.last30d.impressions).toEqual({ total: 1, bySurface: { search: 1 } });

    // B keeps its own posting's exposure plus the person row it read.
    const theirSummary = await getEmployerActivitySummary(t.db, otherContext(), {
      side: "staff",
      personId: null,
    });
    expect(theirSummary.total.impressions).toEqual({
      total: 2,
      bySurface: { search: 1, scout: 1 },
    });
  });

  it("window math: 31-days-ago events appear in total only; 1-day-ago in both", async () => {
    const candidate = await seedPerson({ name: "Candidate" });
    const job = await seedJob();

    await seedImpression(context(), {
      viewerToken: candidate.subjectToken,
      jobId: job.id,
      surface: "match",
      occurredAt: daysAgo(31),
    });
    await seedImpression(context(), {
      viewerToken: candidate.subjectToken,
      jobId: job.id,
      surface: "search",
      occurredAt: daysAgo(1),
    });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: job.id,
      occurredAt: daysAgo(31),
    });
    await seedOutcome(context(), {
      personToken: candidate.subjectToken,
      jobId: job.id,
      kind: "hired",
      occurredAt: daysAgo(31),
    });
    await seedOutcome(context(), {
      personToken: candidate.subjectToken,
      jobId: job.id,
      kind: "agreed",
      occurredAt: daysAgo(1),
    });

    const summary = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });
    // One candidate on two surfaces: one person per surface, one person overall.
    expect(summary.total.impressions).toEqual({ total: 1, bySurface: { match: 1, search: 1 } });
    expect(summary.last30d.impressions).toEqual({ total: 1, bySurface: { match: 0, search: 1 } });
    expect(summary.total.interestsReceived).toBe(1);
    expect(summary.last30d.interestsReceived).toBe(0);
    expect(summary.total.outcomes).toMatchObject({ hired: 1, agreed: 1 });
    expect(summary.last30d.outcomes).toMatchObject({ hired: 0, agreed: 1 });
  });

  it("a page re-read shows the same list to the same person again: two serves, one person", async () => {
    const candidate = await seedPerson({ name: "Re-reader" });
    const jobA = await seedJob({ title: "First" });
    const jobB = await seedJob({ title: "Second" });
    const shown = {
      viewerToken: candidate.subjectToken,
      itemKind: "job" as const,
      surface: "web:job-browse",
      rankerVersion: "test-ranker",
      refs: [jobA.id, jobB.id],
    };
    // The page serves its list, a write re-reads it, and the same list is
    // served again — the log keeps both serves.
    await recordShownImpressions(t.db, null, shown);
    await recordShownImpressions(t.db, null, shown);
    expect(await countRows("impressions")).toBe(4);

    const summary = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });
    const onePerson = { total: 1, bySurface: { "web:job-browse": 1 } };
    expect(summary.total.impressions).toEqual(onePerson);
    expect(summary.last30d.impressions).toEqual(onePerson);
  });

  it("the same person shown again a month later is still one person in each window", async () => {
    const candidate = await seedPerson({ name: "Returning" });
    const job = await seedJob();
    for (const occurredAt of [daysAgo(31), daysAgo(1)]) {
      await seedImpression(context(), {
        viewerToken: candidate.subjectToken,
        jobId: job.id,
        surface: "search",
        occurredAt,
      });
    }

    const summary = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });
    expect(summary.total.impressions).toEqual({ total: 1, bySurface: { search: 1 } });
    expect(summary.last30d.impressions).toEqual({ total: 1, bySurface: { search: 1 } });
  });

  it("two people shown on one surface are two", async () => {
    const job = await seedJob();
    for (const name of ["Alice", "Bob"]) {
      const viewer = await seedPerson({ name });
      await seedImpression(context(), {
        viewerToken: viewer.subjectToken,
        jobId: job.id,
        surface: "search",
      });
    }

    const summary = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });
    const twoPeople = { total: 2, bySurface: { search: 2 } };
    expect(summary.total.impressions).toEqual(twoPeople);
    expect(summary.last30d.impressions).toEqual(twoPeople);
  });

  it("counts sent scout verbs", async () => {
    const candidate = await seedPerson({ name: "Candidate" });
    const hirer = await seedPerson({ name: "Hirer" });
    const job = await seedJob();
    await seedEngineExposure(t.db, context(), {
      personToken: candidate.subjectToken,
      jobId: job.id,
    });
    await recordInterest(t.db, context(), {
      actorToken: hirer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId: job.id,
    });

    const summary = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });
    expect(summary.total.interestsSent).toBe(1);
    expect(summary.total.interestsReceived).toBe(0);
    expect(summary.last30d.interestsSent).toBe(1);
  });

  it("suppressed signals stay suppressed: negatives/weak verbs and availability change NOTHING", async () => {
    const candidate = await seedPerson({ name: "Candidate" });
    const job = await seedJob();
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: job.id,
    });
    const before = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });

    // Every suppressed vocabulary item, seeded AFTER the baseline.
    const otherJob = await seedJob({ title: "Second Job" });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "not_interested",
      personToken: candidate.subjectToken,
      jobId: otherJob.id,
    });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "dismissed",
      personToken: candidate.subjectToken,
      jobId: job.id,
    });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "saved",
      personToken: candidate.subjectToken,
      jobId: otherJob.id,
    });
    await t.db.insert(availabilitySignals).values({
      provenance: "provided",
      occurredAt: new Date(),
      personToken: candidate.subjectToken,
      kind: "actively_looking",
    });

    // Deep equality: nothing moved, and the shape has no field that could
    // carry a suppressed signal (spec non-goal 3).
    const after = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });
    expect(after).toEqual(before);
    expect(Object.keys(after.total).sort()).toEqual([
      "applications",
      "impressions",
      "interestsReceived",
      "interestsSent",
      "outcomes",
    ]);
  });

  it("applications counts a transition-less fresh candidacy AND an erased-but-transitioned one", async () => {
    const job = await seedJob();
    const fresh = await seedPerson({ name: "Fresh Applicant" });
    const erased = await seedPerson({ name: "Erased Applicant" });
    await openCandidacyForTest(t.db, { personId: fresh.id, jobId: job.id });
    const erasedApplied = await openCandidacyForTest(t.db, {
      personId: erased.id,
      jobId: job.id,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: erasedApplied.candidacy.id,
      to: "screening_passed",
    });

    expect(
      (await getEmployerActivitySummary(t.db, context(), { side: "staff", personId: null })).total
        .applications,
    ).toBe(2);

    // Erasure sweeps the candidacy row; its transitions keep it countable.
    await deletePerson(t.db, erased.id);
    const summary = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: null,
    });
    expect(summary.total.applications).toBe(2);
    expect(summary.last30d.applications).toBe(2);
  });
});

describe("listJobFunnelSummaries", () => {
  it("zero-fills all 8 states per job and counts reached stages from history", async () => {
    const job = await seedJob({ title: "Funnel Job" });
    const alice = await seedPerson({ name: "Alice" });
    const bob = await seedPerson({ name: "Bob" });

    // Alice advances applied → screening_passed → interviewing.
    const aliceApplied = await openCandidacyForTest(t.db, { personId: alice.id, jobId: job.id });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: aliceApplied.candidacy.id,
      to: "screening_passed",
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: aliceApplied.candidacy.id,
      to: "interviewing",
    });
    // Bob forward-jumps applied → offered (ADR-0066 allows stage skips).
    const bobApplied = await openCandidacyForTest(t.db, { personId: bob.id, jobId: job.id });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: bobApplied.candidacy.id,
      to: "offered",
    });

    const emptyJob = await seedJob({ title: "No Candidacies" });
    const summaries = await listJobFunnelSummaries(t.db, context(), {
      side: "staff",
      personId: null,
    });

    const funnel = summaries.find((entry) => entry.jobId === job.id);
    expect(funnel?.reached).toEqual({
      applied: 2,
      screening_passed: 1,
      interviewing: 1,
      offered: 1, // the forward jump — screening_passed/interviewing NOT incremented
      accepted: 0,
      converted: 0,
      withdrawn: 0,
      declined: 0,
    });
    const empty = summaries.find((entry) => entry.jobId === emptyJob.id);
    expect(empty?.reached).toEqual({
      applied: 0,
      screening_passed: 0,
      interviewing: 0,
      offered: 0,
      accepted: 0,
      converted: 0,
      withdrawn: 0,
      declined: 0,
    });
  });

  it("funnel survives erasure while live pipeline counts drop — side by side", async () => {
    const job = await seedJob({ title: "Erasure Job" });
    const person = await seedPerson({ name: "To Be Erased" });
    const applied = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: applied.candidacy.id,
      to: "screening_passed",
    });

    const funnelBefore = (
      await listJobFunnelSummaries(t.db, context(), { side: "staff", personId: null })
    ).find((entry) => entry.jobId === job.id);
    const liveBefore = (
      await listJobPipelineSummaries(t.db, context(), { side: "staff", personId: null })
    ).find((entry) => entry.jobId === job.id);
    expect(funnelBefore?.reached).toMatchObject({ applied: 1, screening_passed: 1 });
    expect(liveBefore?.counts).toMatchObject({ screening_passed: 1 });

    await deletePerson(t.db, person.id);

    const funnelAfter = (
      await listJobFunnelSummaries(t.db, context(), { side: "staff", personId: null })
    ).find((entry) => entry.jobId === job.id);
    const liveAfter = (
      await listJobPipelineSummaries(t.db, context(), { side: "staff", personId: null })
    ).find((entry) => entry.jobId === job.id);
    expect(funnelAfter?.reached).toEqual(funnelBefore?.reached);
    expect(liveAfter?.counts).toMatchObject({ applied: 0, screening_passed: 0 });
  });

  it("a confirmed interview reaches interviewing once per candidacy, with or without the stage, and survives erasure", async () => {
    const job = await seedJob({ title: "Interviews" });
    const [confirmedOnly, confirmedAndMoved, waiting] = await Promise.all(
      ["Confirmed", "Confirmed And Moved", "Waiting"].map((name) => seedPerson({ name })),
    );
    if (!confirmedOnly || !confirmedAndMoved || !waiting) throw new Error("missing persons");
    for (const person of [confirmedOnly, confirmedAndMoved, waiting]) {
      const { candidacy } = await openCandidacyForTest(t.db, {
        personId: person.id,
        jobId: job.id,
      });
      if (person === waiting) continue;
      const slot = await proposeInterviewSlot(t.db, context(), {
        candidacyId: candidacy.id,
        startsAt: new Date(Date.now() + DAY_MS),
      });
      await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
      if (person === confirmedAndMoved) {
        await transitionCandidacy(t.db, staffRecordViewer(context()), {
          candidacyId: candidacy.id,
          to: "interviewing",
        });
      }
    }
    const reached = async () =>
      (await listJobFunnelSummaries(t.db, context(), { side: "staff", personId: null })).find(
        (entry) => entry.jobId === job.id,
      )?.reached;
    expect(await reached()).toMatchObject({ applied: 3, interviewing: 2 });

    await deletePerson(t.db, confirmedOnly.id);
    await deletePerson(t.db, confirmedAndMoved.id);
    await deletePerson(t.db, waiting.id);
    expect(
      await getEmployerActivitySummary(t.db, context(), { side: "staff", personId: null }),
    ).toMatchObject({
      total: { applications: 3 },
      last30d: { applications: 3 },
    });
    expect(await t.db.select().from(erasedSelectionCounts)).toMatchObject([
      { activityCount: 2, funnelCount: 1 },
    ]);
    expect(await reached()).toMatchObject({ applied: 3, interviewing: 2 });
  });

  it("omits cross-organization jobs and orders (created_at desc, id)", async () => {
    const older = await seedJob({ title: "Older" });
    await t.db
      .update(jobs)
      .set({ createdAt: daysAgo(2) })
      .where(sql`${jobs.id} = ${older.id}`);
    const newer = await seedJob({ title: "Newer" });
    const foreign = await seedJob({ organizationId: otherOrganizationId, title: "Foreign" });

    const summaries = await listJobFunnelSummaries(t.db, context(), {
      side: "staff",
      personId: null,
    });
    expect(summaries.map((entry) => entry.jobId)).toEqual([newer.id, older.id]);
    expect(summaries.map((entry) => entry.jobId)).not.toContain(foreign.id);
    expect(summaries[0]?.title).toBe("Newer");
    expect(summaries[0]?.published).toBe(true);
  });
});

describe("analytics reads are side-effect free", () => {
  it("impressions and notification_deliveries counts are identical before and after both reads", async () => {
    const candidate = await seedPerson({ name: "Candidate" });
    const job = await seedJob();
    await seedImpression(context(), { viewerToken: candidate.subjectToken, jobId: job.id });
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: job.id });

    const impressionsBefore = await countRows("impressions");
    const deliveriesBefore = await countRows("notification_deliveries");

    await getEmployerActivitySummary(t.db, context(), { side: "staff", personId: null });
    await listJobFunnelSummaries(t.db, context(), { side: "staff", personId: null });

    expect(await countRows("impressions")).toBe(impressionsBefore);
    expect(await countRows("notification_deliveries")).toBe(deliveriesBefore);
  });
});

describe("assignee-only jobs and the activity summary (ADR-0149)", () => {
  it("every job-carrying source vanishes from a non-assignee's summary and stays for the assignee", async () => {
    const owner = await seedPerson({ name: "Private Assignee" });
    const stranger = await seedPerson({ name: "General Outsider" });
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: owner.id, role: "member" as const },
      { organizationId, personId: stranger.id, role: "member" as const },
    ]);
    const job = await seedJob({ title: "Private job" });
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: owner.id,
      people: { owners: [owner.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    // One event per gated source on the confidential job: the owner shown a
    // candidate for it (an exposure row carrying the job in its context), a
    // candidate shown the job itself (the job is the item), a scout verb and
    // an application (candidacy).
    const candidate = await seedPerson({ name: "Viewer Candidate" });
    await recordImpressions(t.db, null, [
      {
        viewerToken: candidate.subjectToken,
        itemKind: "job",
        itemRef: job.id,
        surface: "browse",
        rank: 0,
        setHash: "d".repeat(64),
        rankerVersion: "test-ranker",
        provenance: "observed",
        occurredAt: new Date(),
      },
    ]);
    await recordImpressions(t.db, context(), [
      {
        viewerToken: owner.subjectToken,
        itemKind: "person",
        itemRef: crypto.randomUUID(),
        surface: "match",
        rank: 0,
        setHash: "c".repeat(64),
        rankerVersion: "test-ranker",
        provenance: "observed",
        occurredAt: new Date(),
        context: { jobId: job.id },
      },
    ]);
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      actorToken: owner.subjectToken,
      personToken: crypto.randomUUID(),
      jobId: job.id,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: new Date(),
    });
    const applicant = await seedPerson({ name: "Applicant User" });
    await openCandidacyForTest(t.db, { personId: applicant.id, jobId: job.id });

    const forStranger = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: stranger.id,
    });
    expect(forStranger.total.impressions).toEqual({ total: 0, bySurface: {} });
    expect(forStranger.total.interestsSent).toBe(0);
    expect(forStranger.total.applications).toBe(0);

    const forOwner = await getEmployerActivitySummary(t.db, context(), {
      side: "staff",
      personId: owner.id,
    });
    expect(forOwner.total.impressions).toEqual({ total: 2, bySurface: { match: 1, browse: 1 } });
    expect(forOwner.total.interestsSent).toBe(1);
    expect(forOwner.total.applications).toBe(1);
    await deletePerson(t.db, applicant.id);
    const hidden = { side: "staff", personId: stranger.id } as const;
    expect(await getEmployerActivitySummary(t.db, context(), hidden)).toEqual(forStranger);
    expect(await listJobFunnelSummaries(t.db, context(), hidden)).toEqual([]);
    expect(
      await getEmployerActivitySummary(t.db, context(), { side: "staff", personId: owner.id }),
    ).toEqual(forOwner);
  });
});

it("retains three openings without stage changes after erasure, with only two still live", async () => {
  const job = await seedJob();
  const viewer = { side: "staff", personId: null } as const;
  const people = await Promise.all([seedPerson(), seedPerson(), seedPerson()]);
  for (const person of people)
    await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
  const checkCounts = async () => {
    const funnel = first(await listJobFunnelSummaries(t.db, context(), viewer));
    const summary = await getEmployerActivitySummary(t.db, context(), viewer);
    const { applied, ...later } = funnel.reached;
    expect.soft(applied).toBe(3);
    expect(Object.values(later)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect.soft(summary.total.applications).toBe(3);
    expect.soft(summary.last30d.applications).toBe(3);
  };
  await checkCounts();
  await deletePerson(t.db, first(people).id);
  await checkCounts();
  expect(first(await listJobPipelineSummaries(t.db, context(), viewer)).counts.applied).toBe(2);
  expect((await getEmployerActivitySummary(t.db, otherContext(), viewer)).total.applications).toBe(
    0,
  );
  expect(await listJobFunnelSummaries(t.db, otherContext(), viewer)).toEqual([]);
});

it("includes an erased opening until exactly 30 days and leaves old openings out of the window", async () => {
  const now = Date.now();
  vi.setSystemTime(now);
  try {
    const job = await seedJob();
    for (const age of [31, 30, 1]) {
      const person = await seedPerson();
      await openCandidacyForTest(t.db, {
        jobId: job.id,
        personId: person.id,
        occurredAt: daysAgo(age),
      });
      await deletePerson(t.db, person.id);
    }
    const viewer = { side: "staff", personId: null } as const;
    const read = () => getEmployerActivitySummary(t.db, context(), viewer);
    expect((await read()).last30d.applications).toBe(2);
    expect(first(await t.db.select().from(erasedSelectionCounts)).deadlines).toEqual([
      new Date(now),
      daysAgo(-29),
    ]);
    vi.setSystemTime(now + 1);
    expect(await read()).toMatchObject({
      total: { applications: 3 },
      last30d: { applications: 1 },
    });
    expect(first(await listJobFunnelSummaries(t.db, context(), viewer)).reached.applied).toBe(3);
  } finally {
    vi.useRealTimers();
  }
});
