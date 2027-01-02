import {
  adoptOrgBriefDefaults,
  getJobBriefCriteria,
  getJobFitReport,
  grantConsent,
  impressions,
  interests,
  jobFitReports,
  jobs,
  listEmployerMatchedDecisions,
  llmSpendLedger,
  MATCHED_CANDIDATES_SURFACES,
  matchCards,
  matchRankings,
  organizations,
  orgMemberships,
  persons,
  profileVersions,
  recordImpressions,
  recordInterest,
  recordLlmSpend,
  requisitions,
  candidacies,
  saveJobBrief,
  saveJobPeople,
  saveOrgBriefDefaults,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { recordLaneLatency } from "@matchwire/observability/lane-latency";
import {
  type AssessmentMaterial,
  type CandidateProfile,
  JOB_FIT_REJUDGE_MAX_ATTEMPTS,
  JOB_FIT_REJUDGE_TASK,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIT_PAIR_SCAN_LIMIT,
  type JobFitScanDeps,
  runJobFitScan,
  runJobFitScanForJob,
  runJobFitScanForPerson,
} from "./job-fit-scan";

// The observation seam is mocked so the latency records are ASSERTABLE calls;
// the seam→span half is covered in `@matchwire/observability`'s own tests.
vi.mock("@matchwire/observability/lane-latency", () => ({ recordLaneLatency: vi.fn() }));

const NOW = new Date("2026-07-30T06:00:00Z");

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

async function seedJobWithBrief(): Promise<string> {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding SRE",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: NOW,
      })
      .returning(),
  );
  await saveJobBrief(t.db, context(), {
    jobId: job.id,
    brief: {
      meetCriteria: "Meet candidates who can explain design decisions",
      declineCriteria: "Decline candidates seeking management only",
    },
  });
  return job.id;
}

// The organization has no grant. Add work experience because the anonymous view omits basics.
async function seedPersonWithProfile(name: string): Promise<string> {
  const profile = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name, summary: "Seven years in SRE, led infrastructure design." },
    work: [
      { name: "Former Employer Ltd.", position: "SRE", summary: "Led infrastructure design." },
    ],
    // A match card stands only while the person's intentions keep them in matching.
    mobility: "actively_looking",
  } as CandidateProfile;
  const person = first(await t.db.insert(persons).values({ name, resume: profile }).returning());
  await t.db.insert(profileVersions).values({ personId: person.id, version: 1, resume: profile });
  return person.id;
}

async function seedActiveCandidacy(
  jobId: string,
  personId: string,
  appliedAt: Date = NOW,
): Promise<void> {
  const seat = first(
    await t.db
      .insert(requisitions)
      .values({ organizationId, jobId, state: "open" })
      .onConflictDoUpdate({
        target: [requisitions.organizationId, requisitions.jobId],
        set: { state: "open" },
      })
      .returning(),
  );
  await t.db.insert(candidacies).values({
    organizationId,
    requisitionId: seat.id,
    personId,
    state: "applied",
    appliedAt,
    stateChangedAt: NOW,
  });
}

const deriveExtract = vi.fn(async () => ({
  criteria: [
    { kind: "meet" as const, text: "Can explain design decisions in their own words" },
    { kind: "decline" as const, text: "Seeking management only" },
  ],
}));
const judgeExtract = vi.fn(async () => ({
  judgments: [
    {
      criterionId: "meet-1",
      verdict: "supports" as const,
      sourceKind: "profile",
      sourceRef: "profile:work[0]",
      text: "Profile cites infrastructure design leadership.",
    },
    {
      criterionId: "decline-1",
      verdict: "unknown" as const,
      sourceKind: "",
      sourceRef: "",
      text: "",
    },
  ],
}));

const deps = (): JobFitScanDeps => ({
  now: () => NOW,
  derive: { extract: deriveExtract },
  judge: { extract: judgeExtract },
});

describe("runJobFitScan executes extraction and evaluation", () => {
  beforeEach(() => {
    deriveExtract.mockClear();
    judgeExtract.mockClear();
  });

  it("an ACTIVE candidacy pair derives criteria once and stores one seated report", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);

    const result = await runJobFitScan(t.db, deps());
    expect(result).toMatchObject({ pairs: 1, derived: 1, judged: 1, skipped: 0, failed: 0 });

    const criteriaRow = await getJobBriefCriteria(t.db, context(), { jobId, briefVersion: 1 });
    expect(criteriaRow?.payload.criteria.map((criterion) => criterion.id)).toEqual([
      "meet-1",
      "decline-1",
    ]);

    const report = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(report?.payload).toMatchObject({
      briefVersion: 1,
      profileVersion: 1,
      disclosureLevel: "anonymous",
      reading: "even",
    });
    expect(report?.payload.judgments).toEqual([
      {
        criterionId: "meet-1",
        verdict: "supports",
        evidence: { text: "Profile cites infrastructure design leadership." },
      },
      { criterionId: "decline-1", verdict: "unknown", evidence: null },
    ]);
  });

  it("counts the discarded sentences of both model calls in the result and stores neither count", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);
    deriveExtract.mockResolvedValueOnce({
      criteria: [
        { kind: "meet", text: "Can explain design decisions" },
        { kind: "meet", text: " " },
      ],
    });
    const unknown = { verdict: "unknown" as const, sourceKind: "", sourceRef: "", text: "" };
    judgeExtract.mockResolvedValueOnce({
      judgments: [
        { ...unknown, criterionId: "meet-1" },
        { ...unknown, criterionId: "meet-1" },
        { ...unknown, criterionId: "no-such-criterion" },
      ],
    });

    // One from the derivation and two from the judgment, so losing either count changes the sum.
    expect(await runJobFitScan(t.db, deps())).toMatchObject({ derived: 1, judged: 1, dropped: 3 });
    const criteria = await getJobBriefCriteria(t.db, context(), { jobId, briefVersion: 1 });
    expect(Object.keys(criteria?.payload ?? {})).toEqual(["criteria"]);
    const report = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(report?.payload).not.toHaveProperty("dropped");
  });

  it("a second run short-circuits BOTH layers — zero LLM calls", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);

    await runJobFitScan(t.db, deps());
    deriveExtract.mockClear();
    judgeExtract.mockClear();

    const second = await runJobFitScan(t.db, deps());
    expect(second).toMatchObject({ derived: 0, judged: 0, skipped: 1 });
    expect(deriveExtract).not.toHaveBeenCalled();
    expect(judgeExtract).not.toHaveBeenCalled();
  });

  it("a brief edit mints a new version and the next run re-derives + re-judges against it", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);
    await runJobFitScan(t.db, deps());

    await saveJobBrief(t.db, context(), {
      jobId,
      brief: {
        meetCriteria: "Meet independent workers",
        declineCriteria: "Decline candidates seeking management only",
      },
    });

    const result = await runJobFitScan(t.db, deps());
    expect(result).toMatchObject({ derived: 1, judged: 1 });
    const criteriaV2 = await getJobBriefCriteria(t.db, context(), { jobId, briefVersion: 2 });
    expect(criteriaV2).not.toBeNull();
    const report = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(report?.payload.briefVersion).toBe(2);
  });

  it("a recent room exposure (engine-stamped jobId) is a pair; stale/foreign log rows are not", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Hana Exposure");
    const [personRow] = await t.db.select({ token: persons.subjectToken }).from(persons);
    const viewer = first(
      await t.db
        .insert(persons)
        .values({
          name: "Viewer",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Viewer" },
          } as CandidateProfile,
        })
        .returning(),
    );
    if (personRow === undefined) throw new Error("seeded person missing");
    await recordImpressions(t.db, context(), [
      {
        viewerToken: viewer.subjectToken,
        itemKind: "person",
        itemRef: personRow.token,
        surface: "web:candidate-match",
        rank: 0,
        setHash: "hash",
        rankerVersion: "test",
        provenance: "observed",
        occurredAt: new Date(NOW.getTime() - 60_000),
        context: { jobId },
      },
      // A row without the engine stamp never resolves to a pair.
      {
        viewerToken: viewer.subjectToken,
        itemKind: "person",
        itemRef: personRow.token,
        surface: "web:candidate-match",
        rank: 1,
        setHash: "hash",
        rankerVersion: "test",
        provenance: "observed",
        occurredAt: new Date(NOW.getTime() - 60_000),
      },
    ]);

    const result = await runJobFitScan(t.db, deps());
    expect(result).toMatchObject({ pairs: 1, judged: 1 });
    await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.not.toBeNull();
  });

  it("failure bands store nothing: a dead judge leaves no report, a dead deriver leaves no criteria", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);

    const deadJudge = await runJobFitScan(t.db, {
      now: () => NOW,
      derive: { extract: deriveExtract },
      judge: {
        extract: async () => {
          throw new Error("LLM down");
        },
      },
    });
    expect(deadJudge).toMatchObject({ derived: 1, judged: 0, failed: 1 });
    await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.toBeNull();

    await truncateAll(t.db);
    organizationId = first(
      await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
    ).id;
    const jobId2 = await seedJobWithBrief();
    const personId2 = await seedPersonWithProfile("Jiro Candidate");
    await seedActiveCandidacy(jobId2, personId2);
    const deadDeriver = await runJobFitScan(t.db, {
      now: () => NOW,
      derive: {
        extract: async () => {
          throw new Error("LLM down");
        },
      },
      judge: { extract: judgeExtract },
    });
    expect(deadDeriver).toMatchObject({ derived: 0, judged: 0, failed: 1 });
    await expect(
      getJobBriefCriteria(t.db, context(), { jobId: jobId2, briefVersion: 1 }),
    ).resolves.toBeNull();
    await expect(
      getJobFitReport(t.db, context(), { jobId: jobId2, personId: personId2 }),
    ).resolves.toBeNull();
  });

  it("a job without a brief judges nothing and counts honestly", async () => {
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Empty brief",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Empty brief",
            description: "No brief yet.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: NOW,
        })
        .returning(),
    );
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(job.id, personId);

    const result = await runJobFitScan(t.db, deps());
    expect(result).toMatchObject({ pairs: 1, noBrief: 1, derived: 0, judged: 0 });
    expect(deriveExtract).not.toHaveBeenCalled();
    await expect(getJobFitReport(t.db, context(), { jobId: job.id, personId })).resolves.toBeNull();
  });
});

describe("assessment inputs follow the effective disclosure decision", () => {
  const SENTINEL_LABEL = "SENTINEL_HEADLINE_UNDISCLOSED";
  const SENTINEL_SUMMARY = "SENTINEL_SUMMARY_UNDISCLOSED";

  /** The judge seam receives the materials — this reads what the first call saw. */
  function firstJudgeMaterials(): readonly AssessmentMaterial[] | undefined {
    const calls = judgeExtract.mock.calls as unknown as ReadonlyArray<
      readonly [{ materials: readonly AssessmentMaterial[] }]
    >;
    return calls[0]?.[0]?.materials;
  }

  /** A judge that copies every material it was handed into an evidence sentence — the leak amplifier. */
  const echoingJudge = vi.fn(async (input: { materials: readonly AssessmentMaterial[] }) => ({
    judgments: [
      {
        criterionId: "meet-1",
        verdict: "supports" as const,
        sourceKind: "profile",
        sourceRef: input.materials[0]?.ref ?? "",
        text: input.materials
          .map((material) => material.text)
          .join(" / ")
          .slice(0, 200),
      },
    ],
  }));

  async function seedSentinelPerson(): Promise<string> {
    const profile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Sentinel", label: SENTINEL_LABEL, summary: SENTINEL_SUMMARY },
      work: [
        { name: "Former Employer Ltd.", position: "SRE", summary: "Led infrastructure design." },
      ],
    } as CandidateProfile;
    const person = first(
      await t.db.insert(persons).values({ name: "Taro Sentinel", resume: profile }).returning(),
    );
    await t.db.insert(profileVersions).values({ personId: person.id, version: 1, resume: profile });
    return person.id;
  }

  beforeEach(() => {
    deriveExtract.mockClear();
    judgeExtract.mockClear();
    echoingJudge.mockClear();
  });

  it("AC2: without a grant the basics never reach the judge seam nor the stored sentences, and the report is stamped anonymous", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedSentinelPerson();
    await seedActiveCandidacy(jobId, personId);

    const result = await runJobFitScan(t.db, {
      now: () => NOW,
      derive: { extract: deriveExtract },
      judge: { extract: echoingJudge },
    });
    expect(result).toMatchObject({ pairs: 1, judged: 1, unavailable: 0 });

    const seen = echoingJudge.mock.calls[0]?.[0]?.materials;
    expect(seen).toBeDefined();
    expect(seen?.map((material) => material.ref)).not.toContain("profile:headline");
    expect(seen?.map((material) => material.ref)).not.toContain("profile:summary");
    expect(JSON.stringify(seen)).not.toContain(SENTINEL_LABEL);
    expect(JSON.stringify(seen)).not.toContain(SENTINEL_SUMMARY);

    const report = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(report?.payload.disclosureLevel).toBe("anonymous");
    expect(JSON.stringify(report?.payload.judgments)).not.toContain(SENTINEL_LABEL);
    expect(JSON.stringify(report?.payload.judgments)).not.toContain(SENTINEL_SUMMARY);
  });

  it("AC2: under a full grant the same fixture judges the summary and is stamped full", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedSentinelPerson();
    await seedActiveCandidacy(jobId, personId);
    await grantConsent(t.db, {
      personId,
      actorPersonId: personId,
      granteeOrganizationId: organizationId,
      level: "full",
    });

    const result = await runJobFitScan(t.db, {
      now: () => NOW,
      derive: { extract: deriveExtract },
      judge: { extract: echoingJudge },
    });
    expect(result).toMatchObject({ pairs: 1, judged: 1 });

    const seen = echoingJudge.mock.calls[0]?.[0]?.materials;
    expect(seen?.map((material) => material.ref)).toEqual(
      expect.arrayContaining(["profile:headline", "profile:summary", "profile:work[0]"]),
    );
    expect(JSON.stringify(seen)).toContain(SENTINEL_SUMMARY);

    const report = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(report?.payload.disclosureLevel).toBe("full");
  });

  it("a grant moves the digest: the same pair re-judges once after the stage changes, then short-circuits again", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Hana Stage");
    await seedActiveCandidacy(jobId, personId);
    await runJobFitScan(t.db, deps());
    expect(firstJudgeMaterials()?.map((material) => material.ref)).toEqual(["profile:work[0]"]);
    judgeExtract.mockClear();

    await grantConsent(t.db, {
      personId,
      actorPersonId: personId,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    const rerun = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(rerun).toMatchObject({ judged: 1, skipped: 0 });
    expect(firstJudgeMaterials()?.map((material) => material.ref)).toEqual([
      "profile:summary",
      "profile:work[0]",
    ]);
    const after = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(after?.payload.disclosureLevel).toBe("full");
    judgeExtract.mockClear();

    const again = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(again).toMatchObject({ judged: 0, skipped: 1 });
    expect(judgeExtract).not.toHaveBeenCalled();
  });

  it("AC3: a candidate whose only text is in basics has nothing to judge at the anonymous stage — unavailable, no report", async () => {
    const jobId = await seedJobWithBrief();
    const profile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Saburo Basics", summary: "Seven years in SRE, led infrastructure design." },
    } as CandidateProfile;
    const person = first(
      await t.db.insert(persons).values({ name: "Saburo Basics", resume: profile }).returning(),
    );
    await seedActiveCandidacy(jobId, person.id);

    const result = await runJobFitScan(t.db, deps());
    expect(result).toMatchObject({ pairs: 1, derived: 1, judged: 0, unavailable: 1 });
    expect(judgeExtract).not.toHaveBeenCalled();
    await expect(
      getJobFitReport(t.db, context(), { jobId, personId: person.id }),
    ).resolves.toBeNull();
  });
});

// One pair follows a full window. The two jobs can be the same for impressions.
// Candidacies and impressions tie on time across the daily window boundary.
async function seedFullWindow(source: string, siblingJobId: string, jobId: string) {
  // The queue carries the spelling of the UUID stored in the impression.
  const requestedId = source === "impressions" ? jobId.toUpperCase() : jobId;
  const personId = await seedPersonWithProfile("Requested");
  const target = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
  const others = await t.db
    .insert(persons)
    .values(
      Array.from({ length: FIT_PAIR_SCAN_LIMIT }, (_, i) => ({
        name: `Other ${i}`,
        resume: target.resume,
      })),
    )
    .returning({ id: persons.id, subjectToken: persons.subjectToken });
  const secondsAgo = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);

  if (source === "candidacies") {
    // The requested pair has waited the least.
    await seedActiveCandidacy(jobId, personId);
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({
          organizationId,
          jobId: siblingJobId,
          state: "open",
        })
        .returning(),
    );
    await t.db.insert(candidacies).values(
      others.map((person, i) => ({
        organizationId,
        requisitionId: seat.id,
        personId: person.id,
        state: "applied" as const,
        appliedAt: secondsAgo(i + 1),
        stateChangedAt: secondsAgo(1),
      })),
    );
  } else if (source === "impressions") {
    const views = [...others, target].map((person, i) => ({
      organizationId,
      viewerToken: organizationId,
      itemKind: "person" as const,
      itemRef: person.subjectToken,
      surface: MATCHED_CANDIDATES_SURFACES.decisions,
      rank: i,
      setHash: "hash",
      rankerVersion: "test",
      provenance: "observed" as const,
      occurredAt: secondsAgo(person.id === personId ? 2 : 1),
      context: { jobId: person.id === personId ? requestedId : siblingJobId },
    }));
    const duplicate = first(views);
    await t.db
      .insert(impressions)
      .values([
        ...views,
        { ...duplicate, context: { jobId: siblingJobId.toUpperCase() } },
        { ...duplicate, context: { jobId: "malformed" }, occurredAt: NOW },
      ]);
  } else {
    const event = (
      personToken: string,
      jobId: string,
      seconds: number,
      kind: "interested" | "offered" | "withdrawn" = "interested",
    ): typeof interests.$inferInsert => ({
      organizationId,
      jobId,
      personToken,
      kind,
      actorToken: kind === "offered" ? organizationId : personToken,
      direction: kind === "offered" ? "job_to_person" : "person_to_job",
      provenance: "provided",
      occurredAt: secondsAgo(seconds),
    });
    const withdrawn = first(others).subjectToken;
    const answered = first(others.slice(1)).subjectToken;
    await t.db
      .insert(interests)
      .values([
        ...others.map((person, i) => event(person.subjectToken, siblingJobId, i + 5)),
        event(target.subjectToken, jobId, others.length + 5),
        event(withdrawn, jobId, 4),
        event(withdrawn, jobId, 3, "withdrawn"),
        event(answered, jobId, 2, "offered"),
        event(answered, jobId, 1),
      ]);
  }

  const ids = others.map((person) => person.id);
  if (source !== "interests") ids.sort();
  const ordered = ids.map((id) => ({ personId: id, jobId: siblingJobId }));
  ordered.push({ personId, jobId });
  return { requestedId, personId, ordered, resume: target.resume };
}

it.each(["candidacies", "impressions", "interests"])(
  "rotates daily across 501 eligible pairs from %s",
  async (source) => {
    const jobId = await seedJobWithBrief();
    const lastJobId = source === "impressions" ? jobId : await seedJobWithBrief();
    const { ordered, resume } = await seedFullWindow(source, jobId, lastJobId);
    await t.db
      .insert(profileVersions)
      .values(ordered.slice(0, -1).map(({ personId }) => ({ personId, version: 1, resume })));
    const stored = async () =>
      new Set(
        await t.db
          .select({ jobId: jobFitReports.jobId, personId: jobFitReports.personId })
          .from(jobFitReports),
      );

    // NOW falls on budget day 20664. Its window starts at index 378 and omits 377.
    const firstDay = new Set(ordered.filter((_, i) => i !== 377));
    expect(await runJobFitScan(t.db, deps())).toMatchObject({
      pairs: 500,
      judged: 500,
      skipped: 0,
    });
    expect(await stored()).toEqual(firstDay);

    if (source === "candidacies") {
      expect(
        await runJobFitScanForJob(t.db, { organizationId, jobId: lastJobId }, deps()),
      ).toMatchObject({ pairs: 1, skipped: 1 });
      const repeat = await runJobFitScan(t.db, {
        ...deps(),
        now: () => new Date("2026-07-30T21:59:59.999Z"),
      });
      expect(repeat).toMatchObject({ pairs: 500, judged: 0, skipped: 500 });
      expect(await stored()).toEqual(firstDay);
    }

    // 07:00 JST starts the next budget day.
    const next = await runJobFitScan(t.db, {
      ...deps(),
      now: () => new Date("2026-07-30T22:00:00Z"),
    });
    expect(next).toMatchObject({ pairs: 500, judged: 1, skipped: 499 });
    expect(await stored()).toEqual(new Set(ordered));
  },
);

describe("runJobFitScanForJob reassesses a single job after approval", () => {
  beforeEach(() => {
    deriveExtract.mockClear();
    judgeExtract.mockClear();
  });

  it("re-derives the CURRENT brief version's criteria and re-points the pair's report at it", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);
    await runJobFitScan(t.db, deps());
    const before = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(before?.payload.briefVersion).toBe(1);

    // The approval path: a new brief version, then the enqueued single-job re-run.
    await saveJobBrief(t.db, context(), {
      jobId,
      brief: {
        meetCriteria: "Meet candidates who can explain design decisions",
        declineCriteria: "Decline candidates seeking management only. Clarified during revision.",
      },
    });
    deriveExtract.mockClear();
    judgeExtract.mockClear();

    const result = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(result).toMatchObject({ organizations: 1, pairs: 1, derived: 1, judged: 1 });
    const criteria = await getJobBriefCriteria(t.db, context(), { jobId, briefVersion: 2 });
    expect(criteria).not.toBeNull();
    const after = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(after?.payload.briefVersion).toBe(2);
  });

  it("digest-unchanged pairs spend zero LLM calls on the re-run", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);
    await runJobFitScan(t.db, deps());
    deriveExtract.mockClear();
    judgeExtract.mockClear();

    const result = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(result).toMatchObject({ derived: 0, judged: 0, skipped: 1 });
    expect(deriveExtract).not.toHaveBeenCalled();
    expect(judgeExtract).not.toHaveBeenCalled();
  });

  it.each(["candidacies", "impressions", "interests"])(
    "selects the requested job when another job fills the window for %s",
    async (source) => {
      const siblingJobId = await seedJobWithBrief();
      const jobId = await seedJobWithBrief();
      const { requestedId, personId } = await seedFullWindow(source, siblingJobId, jobId);

      const result = await runJobFitScanForJob(
        t.db,
        { organizationId, jobId: requestedId },
        deps(),
      );
      expect(result).toMatchObject({ pairs: 1, judged: 1 });
      expect(judgeExtract).toHaveBeenCalledTimes(1);
      expect(
        await t.db
          .select({ jobId: jobFitReports.jobId, personId: jobFitReports.personId })
          .from(jobFitReports),
      ).toEqual([{ jobId, personId }]);
    },
  );

  it("touches ONLY the named job — a sibling job's pairs stay unjudged", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);
    const siblingJobId = await seedJobWithBrief();
    const siblingPersonId = await seedPersonWithProfile("Jiro Candidate");
    await seedActiveCandidacy(siblingJobId, siblingPersonId);

    const result = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(result).toMatchObject({ pairs: 1, judged: 1 });
    await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.not.toBeNull();
    await expect(
      getJobFitReport(t.db, context(), { jobId: siblingJobId, personId: siblingPersonId }),
    ).resolves.toBeNull();
  });
});

describe("org-defaults inheritance — the scan reads the EFFECTIVE document", () => {
  beforeEach(() => {
    deriveExtract.mockClear();
    judgeExtract.mockClear();
  });

  const MEET_ROW_ID = "00000000-0000-4000-9000-000000000801";

  async function seedOrgDefaults(text: string): Promise<void> {
    await saveOrgBriefDefaults(t.db, context(), {
      doc: { rows: [{ id: MEET_ROW_ID, category: "meet", text }] },
    });
  }

  /** The derive seam receives the composition — this reads what the first call saw. */
  function firstDeriveInput():
    | { meetCriteria: string | null; declineCriteria: string | null }
    | undefined {
    const calls = deriveExtract.mock.calls as unknown as ReadonlyArray<
      readonly [{ meetCriteria: string | null; declineCriteria: string | null }]
    >;
    return calls[0]?.[0];
  }

  it("criteria derive from the composed text — the inherited row's wording reaches the derive seam", async () => {
    await seedOrgDefaults("Meet candidates who discuss incidents calmly");
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);

    const result = await runJobFitScan(t.db, deps());
    expect(result).toMatchObject({ derived: 1, judged: 1 });
    expect(firstDeriveInput()?.meetCriteria).toBe(
      "Meet candidates who discuss incidents calmly\n\nMeet candidates who can explain design decisions",
    );
  });

  it("a brief whose AUTHORED meet/decline are empty still judges when inherited rows compose in", async () => {
    await seedOrgDefaults("Meet candidates who discuss incidents calmly");
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Second SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Second SRE",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: NOW,
        })
        .returning(),
    );
    // The brief row exists (talking only) but authors NO meet/decline text.
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { talkingPoints: "Small team autonomy" },
    });
    const personId = await seedPersonWithProfile("Jiro Candidate");
    await seedActiveCandidacy(job.id, personId);

    const result = await runJobFitScan(t.db, deps());
    expect(result).toMatchObject({ derived: 1, judged: 1, noBrief: 0 });
    expect(firstDeriveInput()?.meetCriteria).toBe("Meet candidates who discuss incidents calmly");
    expect(firstDeriveInput()?.declineCriteria).toBeNull();
  });

  it("a job with NO brief row stays skipped even when org defaults exist (Non-goal 10)", async () => {
    await seedOrgDefaults("Meet candidates who discuss incidents calmly");
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Briefless seat",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Briefless seat",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: NOW,
        })
        .returning(),
    );
    const personId = await seedPersonWithProfile("Saburo Candidate");
    await seedActiveCandidacy(job.id, personId);

    const result = await runJobFitScan(t.db, deps());
    expect(result).toMatchObject({ noBrief: 1, derived: 0, judged: 0 });
    expect(deriveExtract).not.toHaveBeenCalled();
  });

  it("adoption bumps the version and the rejudge re-derives + re-points the report at it", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);
    await runJobFitScan(t.db, deps());
    const before = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(before?.payload.briefVersion).toBe(1);

    // The org mints defaults, the job's owner adopts them (v2), and the
    // adoption-enqueued single-job re-run judges against the NEW composition.
    await seedOrgDefaults("Meet candidates who discuss incidents calmly");
    await adoptOrgBriefDefaults(t.db, context(), { jobId, toVersion: 1 });
    deriveExtract.mockClear();
    judgeExtract.mockClear();

    const result = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(result).toMatchObject({ organizations: 1, pairs: 1, derived: 1, judged: 1 });
    const criteria = await getJobBriefCriteria(t.db, context(), { jobId, briefVersion: 2 });
    expect(criteria).not.toBeNull();
    expect(firstDeriveInput()?.meetCriteria).toContain(
      "Meet candidates who discuss incidents calmly",
    );
    const after = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(after?.payload.briefVersion).toBe(2);
  });
});

describe("unifies exposure from all three employer surfaces", () => {
  beforeEach(async () => {
    deriveExtract.mockClear();
    judgeExtract.mockClear();
    // `truncateAll` leaves the worker's queue alone; the assertions below read it.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  async function seedViewerToken(): Promise<string> {
    return first(
      await t.db
        .insert(persons)
        .values({
          name: "Viewer",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Viewer" },
          } as CandidateProfile,
        })
        .returning(),
    ).subjectToken;
  }

  async function tokenOf(personId: string): Promise<string> {
    return first(
      await t.db
        .select({ token: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, personId)),
    ).token;
  }

  /** One engine-origin exposure row, the shape the company's faces write. */
  async function expose(
    viewerToken: string,
    personId: string,
    jobId: string,
    surface: string,
  ): Promise<void> {
    await recordImpressions(t.db, context(), [
      {
        viewerToken,
        itemKind: "person",
        itemRef: await tokenOf(personId),
        surface,
        rank: 0,
        setHash: "hash",
        rankerVersion: "test",
        provenance: "observed",
        occurredAt: new Date(NOW.getTime() - 60_000),
        context: { jobId },
      },
    ]);
  }

  async function pendingRejudgeJobIds(): Promise<string[]> {
    const result = await t.db.execute(
      sql`SELECT j.payload ->> 'jobId' AS job_id
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
          ORDER BY j.id`,
    );
    return result.rows.map((row) => String(row.job_id));
  }

  // The floor alone — no re-judge run — counts and judges a pair seen on that
  // face (AC2). The representative AI's face is the one written here: the
  // room face is read by "a recent room exposure (engine-stamped jobId) is a
  // pair…" and the home / Decisions face by "AC1/AC5: an exposure on the home
  // / Decisions face…".
  it.each([["mcp:matched-candidates"]] as const)(
    "AC2: the nightly floor alone judges a pair seen only on %s",
    async (surface) => {
      const jobId = await seedJobWithBrief();
      const personId = await seedPersonWithProfile("Hana Exposure");
      await expose(await seedViewerToken(), personId, jobId, surface);

      const result = await runJobFitScan(t.db, deps());

      expect(result).toMatchObject({ pairs: 1, judged: 1 });
      await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.not.toBeNull();
    },
  );

  it("AC2/AC6: the same pair on two faces is ONE pair, and a person row under a surface outside the set is none", async () => {
    const jobId = await seedJobWithBrief();
    const outsideJobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Hana Exposure");
    const viewerToken = await seedViewerToken();
    await expose(viewerToken, personId, jobId, "decisions:matched-candidates");
    await expose(viewerToken, personId, jobId, "mcp:matched-candidates");
    await expose(viewerToken, personId, outsideJobId, "decisions:match-round");

    const result = await runJobFitScan(t.db, deps());

    expect(result).toMatchObject({ pairs: 1, judged: 1 });
    await expect(
      getJobFitReport(t.db, context(), { jobId: outsideJobId, personId }),
    ).resolves.toBeNull();
    expect(await pendingRejudgeJobIds()).toEqual([jobId]);
  });

  it("AC3: a pair drawn ONLY by the home / Decisions read (never the room rail) is judged by the re-judge that read enqueued", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Hana Candidate");
    const staff = first(
      await t.db
        .insert(persons)
        .values({
          name: "Taro Recruiter",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Taro Recruiter" },
          } as CandidateProfile,
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: staff.id, role: "member" });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [staff.id], interviewers: [] },
    });
    await t.db
      .insert(matchCards)
      .values({ personId, jobId, organizationId, drawnAt: NOW, round: 1, position: 0 });

    const page = await listEmployerMatchedDecisions(t.db, context(), {
      personId: staff.id,
      offset: 0,
      limit: 10,
      surface: MATCHED_CANDIDATES_SURFACES.decisions,
      now: NOW,
    });
    expect(page.entries).toHaveLength(1);
    expect((await t.db.select().from(impressions)).map((row) => row.surface)).toEqual([
      MATCHED_CANDIDATES_SURFACES.decisions,
    ]);
    expect(await pendingRejudgeJobIds()).toEqual([jobId]);
    await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.toBeNull();

    const result = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());

    expect(result).toMatchObject({ pairs: 1, judged: 1 });
    await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.not.toBeNull();
  });

  it("AC1/AC5: an exposure on the home / Decisions face enqueues the job's re-judge, running it writes the report, and every later run — the re-judge again, then the floor — spends nothing", async () => {
    const jobId = await seedJobWithBrief();
    const firstPerson = await seedPersonWithProfile("Ichiro Exposure");
    const secondPerson = await seedPersonWithProfile("Jiro Exposure");
    const viewerToken = await seedViewerToken();
    await expose(viewerToken, firstPerson, jobId, "decisions:matched-candidates");
    await expose(viewerToken, secondPerson, jobId, "decisions:matched-candidates");
    // The exposure itself put the job on the queue — one row, folded by key.
    expect(await pendingRejudgeJobIds()).toEqual([jobId]);
    const spent = async () =>
      Object.fromEntries(
        (await t.db.select().from(llmSpendLedger)).map((row) => [row.lane, row.count]),
      );

    const reaction = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());

    expect(reaction).toMatchObject({ pairs: 2, judgeAttempts: 2, judged: 2 });
    for (const personId of [firstPerson, secondPerson]) {
      await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.not.toBeNull();
    }
    expect(await spent()).toEqual({ criteria_derivation: 1, fit_judgement: 2 });

    const again = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(again).toMatchObject({ pairs: 2, judgeAttempts: 0, derivationAttempts: 0, skipped: 2 });
    const floor = await runJobFitScan(t.db, deps());
    expect(floor).toMatchObject({ pairs: 2, judgeAttempts: 0, derivationAttempts: 0, skipped: 2 });
    expect(judgeExtract).toHaveBeenCalledTimes(2);
    expect(await spent()).toEqual({ criteria_derivation: 1, fit_judgement: 2 });
  });
});

describe("delivered interest adds a third source of scan candidates", () => {
  beforeEach(async () => {
    deriveExtract.mockClear();
    judgeExtract.mockClear();
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  async function tokenOf(personId: string): Promise<string> {
    return first(
      await t.db
        .select({ token: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, personId)),
    ).token;
  }

  /** The candidate's own verb on the job, through the one interest choke (the job page's and the card's door alike). */
  async function verb(
    personId: string,
    jobId: string,
    kind: "interested" | "withdrawn" | "saved",
    at: Date = new Date(NOW.getTime() - 60_000),
  ): Promise<void> {
    const token = await tokenOf(personId);
    await recordInterest(t.db, null, {
      actorToken: token,
      direction: "person_to_job",
      kind,
      personToken: token,
      jobId,
      occurredAt: at,
    });
  }

  async function pendingRejudgePayloads(): Promise<{ organizationId: string; jobId: string }[]> {
    const result = await t.db.execute(
      sql`SELECT j.payload
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
          ORDER BY j.id`,
    );
    return result.rows.map((row) => row.payload as { organizationId: string; jobId: string });
  }

  const spent = async () =>
    Object.fromEntries(
      (await t.db.select().from(llmSpendLedger)).map((row) => [row.lane, row.count]),
    );

  it("AC1/AC5: an interest from the job page — no card, no exposure — enqueues the job's re-judge, running it judges the pair, and every later run spends nothing", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Hana Search");
    await verb(personId, jobId, "interested");
    expect(await pendingRejudgePayloads()).toEqual([{ organizationId, jobId }]);
    expect(await t.db.select().from(impressions)).toHaveLength(0);

    const reaction = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());

    expect(reaction).toMatchObject({ pairs: 1, judgeAttempts: 1, judged: 1 });
    await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.not.toBeNull();
    expect(await spent()).toEqual({ criteria_derivation: 1, fit_judgement: 1 });

    const again = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(again).toMatchObject({ pairs: 1, judgeAttempts: 0, derivationAttempts: 0, skipped: 1 });
    const floor = await runJobFitScan(t.db, deps());
    expect(floor).toMatchObject({ pairs: 1, judgeAttempts: 0, derivationAttempts: 0, skipped: 1 });
    expect(judgeExtract).toHaveBeenCalledTimes(1);
    expect(await spent()).toEqual({ criteria_derivation: 1, fit_judgement: 1 });
  });

  it("AC2: an interest that answers an engine card before any company face drew it is judged by the same chain, and no exposure row stands", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Hana Card");
    await t.db
      .insert(matchCards)
      .values({ personId, jobId, organizationId, drawnAt: NOW, round: 1, position: 0 });
    await verb(personId, jobId, "interested");
    expect(await pendingRejudgePayloads()).toEqual([{ organizationId, jobId }]);

    const reaction = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());

    expect(reaction).toMatchObject({ pairs: 1, judged: 1 });
    await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.not.toBeNull();
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });

  it("AC3: the nightly floor alone counts and judges the interest leg; a pair on the exposure leg too is ONE pair, and a candidacy pair keeps its appliedAt", async () => {
    const jobId = await seedJobWithBrief();
    const fromSearch = await seedPersonWithProfile("Ichiro Search");
    const exposedToo = await seedPersonWithProfile("Jiro Exposure");
    const applied = await seedPersonWithProfile("Saburo Applicant");
    await verb(fromSearch, jobId, "interested");
    await verb(exposedToo, jobId, "interested");
    await recordImpressions(t.db, context(), [
      {
        viewerToken: crypto.randomUUID(),
        itemKind: "person",
        itemRef: await tokenOf(exposedToo),
        surface: "web:candidate-match",
        rank: 0,
        setHash: "hash",
        rankerVersion: "test",
        provenance: "observed",
        occurredAt: new Date(NOW.getTime() - 60_000),
        context: { jobId },
      },
    ]);
    const appliedAt = new Date("2026-07-29T00:00:00Z");
    await seedActiveCandidacy(jobId, applied, appliedAt);
    vi.mocked(recordLaneLatency).mockClear();

    const result = await runJobFitScan(t.db, deps());

    expect(result).toMatchObject({ pairs: 3, judgeAttempts: 3, judged: 3 });
    for (const personId of [fromSearch, exposedToo, applied]) {
      await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.not.toBeNull();
    }
    expect(vi.mocked(recordLaneLatency).mock.calls).toEqual([
      ["application_to_fit_judgement", { eventAt: appliedAt, outcomeAt: NOW }],
    ]);
  });

  it("AC14: a judge that fails through the retry budget writes no report, and the nightly floor writes the report after", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Hana Search");
    await verb(personId, jobId, "interested", NOW);
    const deadJudge = (): JobFitScanDeps => ({
      now: () => NOW,
      derive: { extract: deriveExtract },
      judge: {
        extract: async () => {
          throw new Error("LLM down");
        },
      },
    });

    for (let attempt = 0; attempt < JOB_FIT_REJUDGE_MAX_ATTEMPTS; attempt += 1) {
      expect(await runJobFitScanForJob(t.db, { organizationId, jobId }, deadJudge())).toMatchObject(
        { pairs: 1, judged: 0, failed: 1 },
      );
    }
    await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.toBeNull();

    const floor = await runJobFitScan(t.db, deps());
    expect(floor).toMatchObject({ pairs: 1, judged: 1 });
    await expect(getJobFitReport(t.db, context(), { jobId, personId })).resolves.not.toBeNull();
  });

  it("AC19: the single-job re-judge takes the interest leg first, then candidacies, then exposures; the nightly floor keeps candidacies, exposures, interests", async () => {
    const jobId = await seedJobWithBrief();
    const seedNamed = async (name: string, summary: string): Promise<string> => {
      const profile = {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name },
        work: [{ name: "Former Employer Ltd.", position: "SRE", summary }],
      } as CandidateProfile;
      const person = first(
        await t.db.insert(persons).values({ name, resume: profile }).returning(),
      );
      await t.db
        .insert(profileVersions)
        .values({ personId: person.id, version: 1, resume: profile });
      return person.id;
    };
    const exposedPerson = await seedNamed("Ichiro Exposure", "Exposure material");
    const interestedPerson = await seedNamed("Jiro Interest", "Interest material");
    const appliedPerson = await seedNamed("Saburo Applicant", "Application material");
    await recordImpressions(t.db, context(), [
      {
        viewerToken: crypto.randomUUID(),
        itemKind: "person",
        itemRef: await tokenOf(exposedPerson),
        surface: "web:candidate-match",
        rank: 0,
        setHash: "hash",
        rankerVersion: "test",
        provenance: "observed",
        occurredAt: new Date(NOW.getTime() - 60_000),
        context: { jobId },
      },
    ]);
    await verb(interestedPerson, jobId, "interested");
    await seedActiveCandidacy(jobId, appliedPerson);
    const judgedMaterials = () =>
      judgeExtract.mock.calls.map((call) =>
        (call as unknown as [{ materials: { text: string }[] }])[0].materials[0]?.text
          .split(" / ")
          .at(-1),
      );

    await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(judgedMaterials()).toEqual([
      "Interest material",
      "Application material",
      "Exposure material",
    ]);

    await t.db.delete(jobFitReports);
    judgeExtract.mockClear();
    await runJobFitScan(t.db, deps());
    expect(judgedMaterials()).toEqual([
      "Application material",
      "Exposure material",
      "Interest material",
    ]);
  });

  it("AC10: an interest on a job without a brief is counted noBrief and spends nothing", async () => {
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "No note",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "No note",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: NOW,
        })
        .returning(),
    );
    const personId = await seedPersonWithProfile("Hana Search");
    await verb(personId, job.id, "interested");

    const reaction = await runJobFitScanForJob(t.db, { organizationId, jobId: job.id }, deps());

    expect(reaction).toMatchObject({
      pairs: 1,
      noBrief: 1,
      judgeAttempts: 0,
      derivationAttempts: 0,
    });
    await expect(getJobFitReport(t.db, context(), { jobId: job.id, personId })).resolves.toBeNull();
    expect(await spent()).toEqual({});
  });
});

describe("the daily spend ledger (ADR-0199)", () => {
  beforeEach(() => {
    deriveExtract.mockClear();
    judgeExtract.mockClear();
  });
  const spendRows = () => t.db.select().from(llmSpendLedger);
  const byLane = async () =>
    Object.fromEntries((await spendRows()).map((row) => [row.lane, row.count]));

  it("never stops the walk on a run-wide count: 60 jobs × 4 candidates are all derived and judged (AC3)", async () => {
    // 60 derivations and 240 judgements, past the 50 and 200 the retired
    // run-wide ceilings used to cut at. The window (500 per source) is the
    // only ceiling on what one organization's run reads.
    const personIds = [];
    for (const name of [
      "Ichiro Candidate",
      "Jiro Applicant",
      "Saburo Candidate",
      "Shiro Candidate",
    ]) {
      personIds.push(await seedPersonWithProfile(name));
    }
    const jobIds = [];
    for (let index = 0; index < 60; index += 1) {
      const jobId = await seedJobWithBrief();
      jobIds.push(jobId);
      for (const personId of personIds) await seedActiveCandidacy(jobId, personId);
    }

    const result = await runJobFitScan(t.db, deps());

    expect(result.pairs).toBe(240);
    expect(result.derivationAttempts).toBe(60);
    expect(result.derived).toBe(60);
    expect(result.judgeAttempts).toBe(240);
    expect(result.judged).toBe(240);
    expect(result).not.toHaveProperty("deferred");
    expect(await byLane()).toEqual({ criteria_derivation: 60, fit_judgement: 240 });
  });

  it("the single-job re-judgement accounts the same way (AC6)", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);
    await recordLlmSpend(t.db, { lane: "brief_revision", count: 1001, now: NOW });

    const result = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());

    expect(result).toMatchObject({ derived: 1, judged: 1 });
    expect(await byLane()).toMatchObject({ criteria_derivation: 1, fit_judgement: 1 });
  });
});

describe("application_to_fit_judgement observations", () => {
  beforeEach(() => {
    deriveExtract.mockClear();
    judgeExtract.mockClear();
    vi.mocked(recordLaneLatency).mockClear();
  });

  it("a digest-drift re-judgement (existing report) records NOTHING — its trigger is not the application", async () => {
    const jobId = await seedJobWithBrief();
    const personId = await seedPersonWithProfile("Hana Recheck");
    await seedActiveCandidacy(jobId, personId);
    await runJobFitScan(t.db, deps());
    vi.mocked(recordLaneLatency).mockClear();

    await saveJobBrief(t.db, context(), {
      jobId,
      brief: {
        meetCriteria: "Meet independent workers",
        declineCriteria: "Decline candidates seeking management only",
      },
    });
    const rerun = await runJobFitScanForJob(t.db, { organizationId, jobId }, deps());
    expect(rerun).toMatchObject({ judged: 1 });
    expect(recordLaneLatency).not.toHaveBeenCalled();
  });
});

describe("runJobFitScanForPerson rewrites one person's assessments after profile save", () => {
  const LATER = new Date("2026-07-30T06:10:00Z");

  /** A deriver that turns the brief's own sentence into the one criterion, so a judge call names its job. */
  const labelDerive = vi.fn(async (input: { meetCriteria: string | null }) => ({
    criteria: [{ kind: "meet" as const, text: input.meetCriteria ?? "" }],
  }));
  const labelJudge = vi.fn(
    async (input: {
      criteria: readonly { text: string }[];
      materials: readonly AssessmentMaterial[];
    }) => ({
      judgments: [
        {
          criterionId: "meet-1",
          verdict: "supports" as const,
          sourceKind: "profile",
          sourceRef: input.materials[0]?.ref ?? "",
          text: "Provided.",
        },
      ],
    }),
  );
  const personDeps = (now: Date = NOW): JobFitScanDeps => ({
    now: () => now,
    // biome-ignore lint/suspicious/noExplicitAny: the injected seams are deliberately loosely typed here
    derive: { extract: labelDerive as any },
    // biome-ignore lint/suspicious/noExplicitAny: same
    judge: { extract: labelJudge as any },
  });

  async function seedLabelledJob(label: string, orgId = organizationId): Promise<string> {
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: orgId,
          title: label,
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: label,
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: NOW,
        })
        .returning(),
    );
    await saveJobBrief(
      t.db,
      { organizationId: orgId },
      {
        jobId: job.id,
        brief: { meetCriteria: label, declineCriteria: null },
      },
    );
    return job.id;
  }

  const tokenOf = async (personId: string): Promise<string> =>
    first(
      await t.db
        .select({ token: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, personId)),
    ).token;

  /** The room rail showed the person under the job, and the engine ranked the pair (a real exposure's shape). */
  async function exposeAndRank(
    personId: string,
    jobId: string,
    rank: number,
    orgId = organizationId,
  ): Promise<void> {
    await recordImpressions(t.db, { organizationId: orgId }, [
      {
        viewerToken: crypto.randomUUID(),
        itemKind: "person",
        itemRef: await tokenOf(personId),
        surface: "web:candidate-match",
        rank: 0,
        setHash: "hash",
        rankerVersion: "test",
        provenance: "observed",
        occurredAt: new Date(NOW.getTime() - 60_000),
        context: { jobId },
      },
    ]);
    await t.db.insert(matchRankings).values({
      direction: "person_to_job",
      organizationId: orgId,
      personId,
      jobId,
      rank,
      forwardScore: 0.5,
      fusedScore: 0.5,
      rankingCount: 1,
      retrievers: ["dense"],
      sections: [],
      rankerVersion: "test",
      computedAt: NOW,
    });
  }

  /** What a save does to the stored document: a new version row and the new resume. */
  async function saveNewVersion(personId: string, version: number, profile: CandidateProfile) {
    await t.db.update(persons).set({ resume: profile }).where(eq(persons.id, personId));
    await t.db.insert(profileVersions).values({ personId, version, resume: profile });
  }

  const spendByLane = async () =>
    Object.fromEntries(
      (await t.db.select().from(llmSpendLedger)).map((row) => [row.lane, row.count]),
    );

  beforeEach(() => {
    labelDerive.mockClear();
    labelJudge.mockClear();
    deriveExtract.mockClear();
    judgeExtract.mockClear();
  });

  it("AC1/AC6: rewrites the pair on the NEW profile version without the daily walk, then short-circuits — and the floor finds nothing left to judge", async () => {
    const jobId = await seedLabelledJob("Can explain design decisions");
    const personId = await seedPersonWithProfile("Taro Candidate");
    await seedActiveCandidacy(jobId, personId);
    await runJobFitScan(t.db, personDeps());
    const before = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(before?.payload.profileVersion).toBe(1);
    labelJudge.mockClear();

    await saveNewVersion(personId, 2, {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Candidate", summary: "Seven years in SRE, led infrastructure design." },
      work: [
        {
          name: "Current Employer Ltd.",
          position: "Staff SRE",
          summary: "Designed payment infrastructure for high availability.",
        },
        { name: "Former Employer Ltd.", position: "SRE", summary: "Led infrastructure design." },
      ],
    } as CandidateProfile);
    const result = await runJobFitScanForPerson(t.db, { personId }, personDeps(LATER));

    expect(result).toMatchObject({ organizations: 1, pairs: 1, judgeAttempts: 1, judged: 1 });
    const seen = labelJudge.mock.calls[0]?.[0]?.materials as readonly AssessmentMaterial[];
    expect(JSON.stringify(seen)).toContain(
      "Designed payment infrastructure for high availability.",
    );
    const after = await getJobFitReport(t.db, context(), { jobId, personId });
    expect(after?.payload.profileVersion).toBe(2);
    expect(after?.generatedAt).toEqual(LATER);
    expect(after?.inputDigest).not.toBe(before?.inputDigest);
    expect(await spendByLane()).toMatchObject({ fit_judgement: 2 });

    // Once more, nothing changed: zero attempts, the pair counted skipped, the ledger unmoved.
    labelJudge.mockClear();
    const again = await runJobFitScanForPerson(t.db, { personId }, personDeps(LATER));
    expect(again).toMatchObject({ pairs: 1, judgeAttempts: 0, skipped: 1 });
    // …and the night's floor passes the rewritten pair through its own digest check.
    const floor = await runJobFitScan(t.db, personDeps(new Date("2026-07-30T19:30:00Z")));
    expect(floor).toMatchObject({ pairs: 1, judgeAttempts: 0, skipped: 1 });
    expect(labelJudge).not.toHaveBeenCalled();
    expect(await spendByLane()).toMatchObject({ fit_judgement: 2 });
  });

  it("AC7: each organization's pair is judged on what the consent fold answers IT — anonymous without a grant, full with one", async () => {
    const SENTINEL = "SENTINEL_HEADLINE_UNDISCLOSED";
    const profile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Sentinel", label: SENTINEL },
      work: [
        { name: "Former Employer Ltd.", position: "SRE", summary: "Led infrastructure design." },
      ],
    } as CandidateProfile;
    const person = first(
      await t.db.insert(persons).values({ name: "Taro Sentinel", resume: profile }).returning(),
    );
    await t.db.insert(profileVersions).values({ personId: person.id, version: 1, resume: profile });
    const grantedOrg = first(
      await t.db.insert(organizations).values({ name: "Disclosure Ltd." }).returning(),
    ).id;
    const anonymousJob = await seedLabelledJob("anonymous-org");
    const grantedJob = await seedLabelledJob("granted-org", grantedOrg);
    await exposeAndRank(person.id, anonymousJob, 0);
    await exposeAndRank(person.id, grantedJob, 1, grantedOrg);
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: grantedOrg,
      level: "full",
    });

    const result = await runJobFitScanForPerson(t.db, { personId: person.id }, personDeps());

    expect(result).toMatchObject({ organizations: 2, pairs: 2, judged: 2 });
    const materialsFor = (label: string) =>
      JSON.stringify(
        labelJudge.mock.calls.find((call) => call[0]?.criteria[0]?.text === label)?.[0]?.materials,
      );
    expect(materialsFor("anonymous-org")).not.toContain(SENTINEL);
    expect(materialsFor("granted-org")).toContain(SENTINEL);
    const anonymousReport = await getJobFitReport(t.db, context(), {
      jobId: anonymousJob,
      personId: person.id,
    });
    const grantedReport = await getJobFitReport(
      t.db,
      { organizationId: grantedOrg },
      { jobId: grantedJob, personId: person.id },
    );
    expect(anonymousReport?.payload.disclosureLevel).toBe("anonymous");
    expect(JSON.stringify(anonymousReport?.payload)).not.toContain(SENTINEL);
    expect(grantedReport?.payload.disclosureLevel).toBe("full");
  });

  it("AC8: never reads another person's pair on the same job", async () => {
    const jobId = await seedLabelledJob("shared");
    const personId = await seedPersonWithProfile("Taro Candidate");
    const otherId = await seedPersonWithProfile("Hana Other");
    await seedActiveCandidacy(jobId, personId);
    await seedActiveCandidacy(jobId, otherId);

    const result = await runJobFitScanForPerson(t.db, { personId }, personDeps());

    expect(result).toMatchObject({ pairs: 1, judged: 1 });
    expect(labelJudge).toHaveBeenCalledTimes(1);
    await expect(
      getJobFitReport(t.db, context(), { jobId, personId: otherId }),
    ).resolves.toBeNull();
  });

  it("AC9: a judge failure stores nothing for that pair and the run moves on; an erased person reads nothing and completes", async () => {
    const personId = await seedPersonWithProfile("Taro Candidate");
    const first_ = await seedLabelledJob("first");
    const second = await seedLabelledJob("second");
    await exposeAndRank(personId, first_, 0);
    await exposeAndRank(personId, second, 1);
    labelJudge.mockRejectedValueOnce(new Error("provider down"));

    const result = await runJobFitScanForPerson(t.db, { personId }, personDeps());

    expect(result).toMatchObject({ pairs: 2, judgeAttempts: 2, judged: 1, failed: 1 });
    await expect(getJobFitReport(t.db, context(), { jobId: first_, personId })).resolves.toBeNull();
    await expect(
      getJobFitReport(t.db, context(), { jobId: second, personId }),
    ).resolves.not.toBeNull();
    // Attempts, not successes, reach the ledger — the failing one included.
    expect(await spendByLane()).toMatchObject({ fit_judgement: 2 });

    labelDerive.mockClear();
    labelJudge.mockClear();
    await t.db.delete(persons).where(eq(persons.id, personId));
    const erased = await runJobFitScanForPerson(t.db, { personId }, personDeps());
    expect(erased).toMatchObject({ organizations: 0, pairs: 0, judgeAttempts: 0 });
    expect(labelDerive).not.toHaveBeenCalled();
    expect(labelJudge).not.toHaveBeenCalled();
  });

  it("a job without a brief and a person with nothing to judge count the way the floor counts them — nothing is written", async () => {
    const personId = await seedPersonWithProfile("Taro Candidate");
    const briefless = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "No brief",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "No brief",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: NOW,
        })
        .returning(),
    ).id;
    await exposeAndRank(personId, briefless, 0);

    const result = await runJobFitScanForPerson(t.db, { personId }, personDeps());

    expect(result).toMatchObject({ pairs: 1, noBrief: 1, judgeAttempts: 0, judged: 0 });
    expect(labelJudge).not.toHaveBeenCalled();
  });
});
