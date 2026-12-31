import type {
  CandidateProfile,
  JobFrameAxis,
  JobPosting,
  MatchRankingRowInput,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listCandidateDecisionsPage, listCandidateDecisionsTop } from "./candidate-decisions";
import {
  dismissFrameConsultation,
  FRAME_CONSULTATION_MIN_ADMITTED,
  FRAME_CONSULTATION_SCAN_LIMIT,
  listFrameConsultation,
  listFrameConsultationJobs,
} from "./frame-consultation";
import { recordInterest } from "./interests";
import { replaceMatchRankings } from "./match-rankings";
import { fileMaterialRequest } from "./material-requests";
import {
  frameConsultationDismissals,
  jobs,
  materialRequests,
  organizations,
  orgMemberships,
  type Person,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

let t: TestDb;
let organizationId: string;
let candidate: Person;
let employer: Person;

/** The ranking snapshot's computation time — the card's waitingSince (past-fixed; the queue sorts on it). */
const computedAt = new Date("2026-01-02T00:00:00Z");

/**
 * The person's preferences require at least ¥6,000,000 per year and Tokyo (JP-13).
 * Occupation and workstyle carry no condition, so a posting is outside on
 * at most the two conditioned axes — every fixture names which.
 */
const framedResume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Slot" },
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
} as CandidateProfile;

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
  candidate = first(
    await t.db.insert(persons).values({ name: "Hana Slot", resume: framedResume }).returning(),
  );
  employer = first(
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
});

/** Posting axes relative to the fixture frame; unspecified axes read no_condition/inside. */
const POSTING_AXES = {
  /** Inside on both conditioned axes. */
  inside: {
    jobLocations: ["JP-13"],
    baseSalary: { currency: "JPY", max: 8_000_000, unit: "YEAR" },
  },
  /** Outside on salary alone. */
  salaryOut: {
    jobLocations: ["JP-13"],
    baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" },
  },
  /** Outside on location alone (on-site Osaka). */
  locationOut: {
    jobLocations: ["JP-27"],
    remote: "none",
    baseSalary: { currency: "JPY", max: 8_000_000, unit: "YEAR" },
  },
  /** Outside on BOTH axes — counts nowhere. */
  bothOut: {
    jobLocations: ["JP-27"],
    remote: "none",
    baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" },
  },
} as const satisfies Record<string, Partial<JobPosting>>;

async function seedFrameJob(
  axes: Partial<JobPosting>,
  overrides: { title?: string; published?: boolean } = {},
): Promise<string> {
  const title = overrides.title ?? "Founding Engineer";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Hiring an engineer to design and run payment infrastructure.",
          hiringOrganization: { name: "Acme Ltd." },
          ...axes,
        } as JobPosting,
        publishedAt: overrides.published === false ? null : new Date("2026-01-01T00:00:00Z"),
      })
      .returning(),
  ).id;
}

/** Replace the candidate's forward ranking with `jobIds` at ranks 0..n-1. */
async function seedRanking(
  jobIds: string[],
  overridesByIndex: Record<number, Partial<MatchRankingRowInput>> = {},
): Promise<void> {
  await replaceMatchRankings(
    t.db,
    { direction: "person_to_job", sourceId: candidate.id },
    jobIds.map((jobId, rank) => ({
      counterpartId: jobId,
      rank,
      forwardScore: 0.8,
      fusedScore: 0.05,
      rankingCount: 2,
      retrievers: ["dense", "bm25"] as MatchRankingRowInput["retrievers"],
      sections: [{ section: "skills", weight: 0.05, snippet: `evidence ${rank}` }],
      profileVersion: null,
      jobVersion: 1,
      rankerVersion: "content-rrf-v1",
      computedAt,
      ...overridesByIndex[rank],
    })),
  );
}

async function seedOutsiders(kind: keyof typeof POSTING_AXES, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(await seedFrameJob(POSTING_AXES[kind], { title: `${kind} ${i}` }));
  }
  return ids;
}

describe("listFrameConsultation counting (the honesty rule)", () => {
  it("stands a card when one axis alone keeps out at least the threshold of nearby jobs, naming axis and count", async () => {
    const outs = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking(outs);
    const card = await listFrameConsultation(t.db, { personId: candidate.id });
    expect(card).toEqual({
      axis: "salary",
      admittedCount: FRAME_CONSULTATION_MIN_ADMITTED,
      waitingSince: computedAt,
    });
    const seat = await listFrameConsultationJobs(t.db, { personId: candidate.id, axis: "salary" });
    expect(seat?.computedAt).toEqual(card?.waitingSince);
  });

  it("counts a two-axis-outside job on NO axis — the claim must be true under one relaxation alone (AC5-a)", async () => {
    const outs = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED - 1);
    const both = await seedOutsiders("bothOut", 5);
    await seedRanking([...outs, ...both]);
    expect(await listFrameConsultation(t.db, { personId: candidate.id })).toBeNull();
  });

  it("counts no low-band standing (AC5-b)", async () => {
    const outs = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED);
    // Rank 0's standing sits below the mid cut — content-far, never counted.
    await seedRanking(outs, { 0: { forwardScore: 0.3 } });
    expect(await listFrameConsultation(t.db, { personId: candidate.id })).toBeNull();
  });

  it("counts no job the person already answered with a strong interest verb (AC5-c)", async () => {
    const outs = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking(outs);
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: candidate.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: candidate.subjectToken,
        jobId: outs[0] as string,
      },
    );
    expect(await listFrameConsultation(t.db, { personId: candidate.id })).toBeNull();
  });

  it("stands no card below the threshold (AC5-d) and none when the frame carries no condition", async () => {
    const outs = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED - 1);
    await seedRanking(outs);
    expect(await listFrameConsultation(t.db, { personId: candidate.id })).toBeNull();

    // A frame with no conditions has no outside axis to name.
    await t.db
      .update(persons)
      .set({
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hana Slot" },
        } as CandidateProfile,
      })
      .where(eq(persons.id, candidate.id));
    const withCount = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking(withCount);
    expect(await listFrameConsultation(t.db, { personId: candidate.id })).toBeNull();
  });

  it("counts no unpublished posting and reads only the scan window's top standings", async () => {
    // Unpublished: qualifying axes, no visibility.
    const unpublished: string[] = [];
    for (let i = 0; i < FRAME_CONSULTATION_MIN_ADMITTED; i++) {
      unpublished.push(
        await seedFrameJob(POSTING_AXES.salaryOut, { title: `unpub ${i}`, published: false }),
      );
    }
    await seedRanking(unpublished);
    expect(await listFrameConsultation(t.db, { personId: candidate.id })).toBeNull();

    // Beyond the window: outsiders ranked past the scan limit never enter.
    const fillers = await seedOutsiders("inside", FRAME_CONSULTATION_SCAN_LIMIT);
    const beyond = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking([...fillers, ...beyond]);
    expect(await listFrameConsultation(t.db, { personId: candidate.id })).toBeNull();
  });

  it("counts no job that stopped recruiting, and counts it again once it reopens", async () => {
    const outs = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking(outs);
    const card = await listFrameConsultation(t.db, { personId: candidate.id });
    expect(card?.admittedCount).toBe(FRAME_CONSULTATION_MIN_ADMITTED);
    const job = { organizationId, jobId: outs[0] as string };
    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, job, state);
      expect(await listFrameConsultation(t.db, { personId: candidate.id }), state).toBeNull();
    }
    await setRecruitmentForTest(t.db, job, "open");
    expect(await listFrameConsultation(t.db, { personId: candidate.id })).toEqual(card);
  });

  it("answers a missing person and a person without a computed ranking with one indistinguishable null", async () => {
    expect(await listFrameConsultation(t.db, { personId: employer.id })).toBeNull();
    expect(
      await listFrameConsultation(t.db, { personId: "00000000-0000-0000-0000-000000000000" }),
    ).toBeNull();
  });
});

describe("one card at a time (AC6)", () => {
  it("returns the largest-count axis when several pass the threshold", async () => {
    const largestAxisCount = FRAME_CONSULTATION_MIN_ADMITTED + 1;
    const salary = await seedOutsiders("salaryOut", largestAxisCount);
    const location = await seedOutsiders("locationOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking([...salary, ...location]);
    const card = await listFrameConsultation(t.db, { personId: candidate.id });
    expect(card?.axis).toBe("salary");
    expect(card?.admittedCount).toBe(largestAxisCount);
  });

  it("breaks a tie by the assessment's axis order (location before salary)", async () => {
    const salary = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED);
    const location = await seedOutsiders("locationOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking([...salary, ...location]);
    const card = await listFrameConsultation(t.db, { personId: candidate.id });
    expect(card?.axis).toBe("location");
  });

  it("lists the axis's own kept-out jobs (company, title, band) in ranking order for the detail seat", async () => {
    const salary = await seedOutsiders("salaryOut", 2);
    const location = await seedOutsiders("locationOut", 1);
    await seedRanking([...salary, ...location]);
    const seat = await listFrameConsultationJobs(t.db, {
      personId: candidate.id,
      axis: "salary",
    });
    expect(seat?.jobs.map((row) => row.jobId)).toEqual(salary);
    expect(seat?.jobs[0]).toMatchObject({
      companyName: "Acme Ltd.",
      jobTitle: "salaryOut 0",
      band: "high",
      rankerVersion: "content-rrf-v1",
    });
    expect(seat?.computedAt).toEqual(computedAt);
    // An axis hiding nothing still names the scan's instant; no ranking at all is the scan's own null.
    expect(
      await listFrameConsultationJobs(t.db, { personId: candidate.id, axis: "workstyle" }),
    ).toEqual({ jobs: [], computedAt });
    expect(
      await listFrameConsultationJobs(t.db, { personId: employer.id, axis: "salary" }),
    ).toBeNull();
  });
});

describe("dismissal cooldown (AC7, frozen clock)", () => {
  const dismissedAt = new Date("2026-03-01T00:00:00Z");
  const withinCooldown = new Date("2026-03-14T00:00:00Z");
  const pastCooldown = new Date("2026-03-16T00:00:00Z");

  it("silences the dismissed axis for the cooldown, lets the next-best axis speak, and re-derives only while the threshold still holds", async () => {
    const salary = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED + 1);
    const location = await seedOutsiders("locationOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking([...salary, ...location]);

    const before = await listFrameConsultation(t.db, { personId: candidate.id, now: dismissedAt });
    expect(before?.axis).toBe("salary");

    await dismissFrameConsultation(t.db, {
      personId: candidate.id,
      axis: "salary",
      now: dismissedAt,
    });
    const next = await listFrameConsultation(t.db, { personId: candidate.id, now: dismissedAt });
    expect(next?.axis).toBe("location");

    await dismissFrameConsultation(t.db, {
      personId: candidate.id,
      axis: "location",
      now: dismissedAt,
    });
    expect(
      await listFrameConsultation(t.db, { personId: candidate.id, now: withinCooldown }),
    ).toBeNull();

    // Cooldown passed, threshold still met → the card re-derives naturally.
    const again = await listFrameConsultation(t.db, {
      personId: candidate.id,
      now: pastCooldown,
    });
    expect(again?.axis).toBe("salary");

    // Threshold no longer met past the cooldown → nothing re-derives.
    await seedRanking(salary.slice(0, FRAME_CONSULTATION_MIN_ADMITTED - 1));
    expect(
      await listFrameConsultation(t.db, { personId: candidate.id, now: pastCooldown }),
    ).toBeNull();
  });

  it("returns the row it appended — the same axis and instant the table holds", async () => {
    const returned = await dismissFrameConsultation(t.db, {
      personId: candidate.id,
      axis: "salary",
      now: dismissedAt,
    });
    expect(returned).toEqual({ axis: "salary", dismissedAt: dismissedAt });
    const stored = await t.db
      .select({
        axis: frameConsultationDismissals.axis,
        dismissedAt: frameConsultationDismissals.dismissedAt,
      })
      .from(frameConsultationDismissals)
      .where(eq(frameConsultationDismissals.personId, candidate.id));
    expect(stored).toEqual([returned]);
  });

  it("refuses a token outside the axis vocabulary and a missing person", async () => {
    await expect(
      dismissFrameConsultation(t.db, {
        personId: candidate.id,
        axis: "band" as JobFrameAxis,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      dismissFrameConsultation(t.db, {
        personId: "00000000-0000-0000-0000-000000000000",
        axis: "salary",
      }),
    ).rejects.toThrow(RangeError);
  });
});

describe("the card's seat in the queue reads (AC8, db half)", () => {
  /** An open adhoc ask — a `material` decision with a pinned arrival time. */
  async function seedAskDecision(waitingSince: Date): Promise<void> {
    const jobId = await seedFrameJob(POSTING_AXES.inside, {
      title: `ask ${waitingSince.toISOString()}`,
    });
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    // The asker sits on the organization's roster — the seam refuses anyone
    // else (ADR-0185).
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "member" })
      .onConflictDoNothing();
    const filed = await fileMaterialRequest(
      t.db,
      { organizationId },
      { jobId, personId: candidate.id, kind: "portfolio" },
      employer.id,
    );
    await t.db
      .update(materialRequests)
      .set({ createdAt: waitingSince })
      .where(eq(materialRequests.id, filed.request.id));
  }

  it("returns the frame bucket beside the SQL kinds in the top read — and an empty bucket without a card", async () => {
    const outs = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking(outs);
    const top = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(top.frame.totalCount).toBe(1);
    expect(top.frame.entries).toEqual([
      {
        kind: "frame",
        ref: "salary",
        waitingSince: computedAt,
        subject: { companyName: "", jobTitle: null },
        admittedCount: FRAME_CONSULTATION_MIN_ADMITTED,
      },
    ]);

    await dismissFrameConsultation(t.db, { personId: candidate.id, axis: "salary" });
    const after = await listCandidateDecisionsTop(t.db, { personId: candidate.id });
    expect(after.frame).toEqual({ entries: [], totalCount: 0 });
  });

  it("merges the card into the page at its waitingSince position, exactly once across pages", async () => {
    const outs = await seedOutsiders("salaryOut", FRAME_CONSULTATION_MIN_ADMITTED);
    await seedRanking(outs);
    // Around the snapshot time (2026-01-02): one older, one newer material decision.
    await seedAskDecision(new Date("2026-01-01T12:00:00Z"));
    await seedAskDecision(new Date("2026-01-03T00:00:00Z"));

    const whole = await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit: 10 });
    expect(whole.entries.map((entry) => entry.kind)).toEqual(["material", "frame", "material"]);

    // The first page ends before the card's time; the next one places it, never twice.
    const page1 = await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit: 1 });
    expect(page1.entries).toEqual(whole.entries.slice(0, 1));
    const page2 = await listCandidateDecisionsPage(t.db, { personId: candidate.id, limit: 2 });
    expect(page2.entries).toEqual(whole.entries);
  });
});
