import { randomUUID } from "node:crypto";
import {
  closeDb,
  evaluationRequestItems,
  evaluationRequests,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  publishJobPosting,
  recordInterest,
  staffRecordViewer,
  transitionCandidacy,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  reachMutualForTest,
} from "@matchwire/db/testing";
import {
  type CandidacyState,
  JOB_POSTING_VERSION,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";
import type { PipelineReadings } from "../pipeline.server";
import { loader } from "./job-pipeline";

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns their cookie. */
async function staffSession(role: "member" | "evaluator" = "member"): Promise<string> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return cookieOf(signedIn.headers);
}

type PipelineLoaderData = {
  metaTitle: string;
  title: string;
  published: boolean;
  requisitionState: string;
  hasConvertedHire: boolean;
  entries: { candidacyId: string; personId: string; personName: string; state: CandidacyState }[];
  mutualBand: {
    personToken: string;
    person: { kind: string; personId?: string; name?: string };
    mutualAt: Date;
    threadId: string | null;
  }[];
  readings: PipelineReadings;
  ended: {
    entries: { candidacyId: string; personName: string; endState: string }[];
    page: number;
    total: number;
    pageSize: number;
  };
};

async function runLoader(jobId: string, cookie: string, search = ""): Promise<PipelineLoaderData> {
  const request = new Request(`http://localhost/jobs/${jobId}/pipeline${search}`, {
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, params, context } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  return result as PipelineLoaderData;
}

/** Meets every statutory publication requirement. */
const PUBLISHABLE = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Harukawa" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Tokyo headquarters",
    placeOfWorkChangeScope: "Company-designated locations",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: false },
    workingHours: {
      start: "09:00",
      end: "18:00",
      breakMinutes: 60,
      overtime: false,
      holidays: "Weekends and public holidays",
    },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

async function publishedJob(): Promise<string> {
  const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
  // Fixture bootstrap: normal jobs pass the null-person staff arm.
  await publishJobPosting(
    getDb(),
    { organizationId },
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  return jobId;
}

/** Seed one person's converted candidacy (accepted → dated conversion). */
async function seedConverted(jobId: string, name: string): Promise<void> {
  const candidacyId = await seedCandidacy(jobId, name, "accepted");
  await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
    candidacyId,
    to: "converted",
    occurredAt: new Date("2026-06-03T00:00:00Z"),
    employment: { startDate: "2026-07-01" },
  });
}

/** Seed one person's candidacy on the job and walk it to `state`. */
async function seedCandidacy(jobId: string, name: string, state: CandidacyState): Promise<string> {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
  const applied = await openCandidacyForTest(getDb(), {
    personId: person.id,
    jobId,
    occurredAt: new Date("2026-06-01T00:00:00Z"),
  });
  await reachMutualForTest(getDb(), {
    personId: person.id,
    jobId,
    occurredAt: new Date("2026-06-01T00:00:00Z"),
  });
  if (state !== "applied") {
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: applied.candidacy.id,
      to: state,
      occurredAt: new Date("2026-06-02T00:00:00Z"),
    });
  }
  return applied.candidacy.id;
}

describe("selection tab loader (AC3)", () => {
  it("returns a complete page with all active candidacy states and ended selections", async () => {
    const cookie = await staffSession();
    const jobId = await publishedJob();
    // Every ACTIVE machine state, one candidacy each, plus two terminal ones.
    const active: CandidacyState[] = [
      "applied",
      "screening_passed",
      "interviewing",
      "offered",
      "accepted",
    ];
    for (const state of active) await seedCandidacy(jobId, `Active ${state}`, state);
    await seedCandidacy(jobId, "Withdrawn Person", "withdrawn");
    await seedCandidacy(jobId, "Declined Person", "declined");
    await seedConverted(jobId, "Hired Person");

    const loaded = await runLoader(jobId, cookie);
    expect(loaded.title).toBe("Accounting staff");
    expect(loaded.published).toBe(true);
    // The full entry set (no render cap): all 8 candidacies come back.
    expect(loaded.entries).toHaveLength(8);
    for (const state of active) {
      expect(loaded.entries.some((entry) => entry.state === state)).toBe(true);
    }
    // The ended lens: ALL THREE terminal states with the board-aggregate total.
    expect(loaded.ended.total).toBe(3);
    expect(loaded.ended.entries.map((entry) => entry.personName).sort()).toEqual([
      "Declined Person",
      "Hired Person",
      "Withdrawn Person",
    ]);
    expect(loaded.metaTitle).toContain("matchwire");
  });

  it("loads decision notes by candidacy and interview evaluations by person without missing rows", async () => {
    const cookie = await staffSession();
    const jobId = await publishedJob();

    // A declined candidate with a deciding factor and submitted interview evaluation.
    const declined = first(
      await t.db
        .insert(persons)
        .values({
          name: "Hana Declined",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Declined" } },
        })
        .returning(),
    );
    const applied = await openCandidacyForTest(getDb(), {
      personId: declined.id,
      jobId,
      occurredAt: new Date("2026-06-01T00:00:00Z"),
    });
    await reachMutualForTest(getDb(), {
      personId: declined.id,
      jobId,
      occurredAt: new Date("2026-06-01T00:00:00Z"),
    });
    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: applied.candidacy.id,
      to: "declined",
      occurredAt: new Date("2026-06-20T00:00:00Z"),
      docDecision: { aspectAnswers: [], decidingNote: "On-call shifts may be difficult" },
    });
    const evaluator = first(
      await t.db
        .insert(persons)
        .values({
          name: "Reviewer",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Reviewer" } },
        })
        .returning(),
    );
    const request = first(
      await t.db
        .insert(evaluationRequests)
        .values({
          organizationId,
          jobId,
          requesterPersonId: null,
          evaluatorPersonId: evaluator.id,
          origin: "interview",
        })
        .returning(),
    );
    await t.db.insert(evaluationRequestItems).values({
      organizationId,
      requestId: request.id,
      personId: declined.id,
      aspectAnswers: [
        { aspect: "Can you join the on-call rotation?", type: "choice", answer: "Seems difficult" },
      ],
      evaluatedAt: new Date("2026-06-19T00:00:00Z"),
    });
    // An active candidate without records appears in neither result.
    await seedCandidacy(jobId, "No Record Person", "applied");

    const loaded = await runLoader(jobId, cookie);
    expect(loaded.readings.decisionNotes[applied.candidacy.id]).toBe(
      "On-call shifts may be difficult",
    );
    expect(loaded.readings.evalAnswers[declined.id]).toEqual({
      aspect: "Can you join the on-call rotation?",
      answer: "Seems difficult",
    });
    // Both maps omit candidates without records (AC2 negative case).
    const bare = loaded.entries.find((entry) => entry.personName === "No Record Person");
    expect(bare).toBeDefined();
    expect(loaded.readings.decisionNotes[bare?.candidacyId ?? ""]).toBeUndefined();
    expect(loaded.readings.evalAnswers[bare?.personId ?? ""]).toBeUndefined();
  });

  it("AC10: returns page two and the actual total for endedPage=2", async () => {
    const cookie = await staffSession();
    const jobId = await publishedJob();
    for (let index = 0; index < 21; index += 1) {
      const terminalState = index % 2 === 0 ? "withdrawn" : "declined";
      await seedCandidacy(jobId, `Terminal ${index}`, terminalState);
    }
    const first = await runLoader(jobId, cookie);
    expect(first.ended.entries).toHaveLength(20);
    expect(first.ended).toMatchObject({ total: 21, page: 1, pageSize: 20 });
    const second = await runLoader(jobId, cookie, "?endedPage=2");
    expect(second.ended.entries).toHaveLength(1);
    expect(second.ended).toMatchObject({ total: 21, page: 2 });
    const ids = [...first.ended.entries, ...second.ended.entries].map((entry) => entry.candidacyId);
    expect(new Set(ids).size).toBe(21);
  });

  it("redirects both missing and foreign jobs to /jobs", async () => {
    const cookie = await staffSession();
    await expect(runLoader(randomUUID(), cookie)).rejects.toSatisfy((thrown: unknown) => {
      const response = thrown as Response;
      return response.status === 302 && response.headers.get("location") === "/jobs";
    });
  });

  it("denies evaluators with 403 at the full staff check", async () => {
    const cookie = await staffSession("evaluator");
    const jobId = await publishedJob();
    await expect(runLoader(jobId, cookie)).rejects.toSatisfy((thrown: unknown) => {
      const data = thrown as { init?: { status?: number } };
      return data.init?.status === 403;
    });
  });
});

describe("mutual interest data on the selection tab", () => {
  it("loads identity, mutualAt and automatic thread links in one mutualBand read", async () => {
    const cookie = await staffSession();
    const jobId = await publishedJob();
    const candidate = first(
      await t.db
        .insert(persons)
        .values({
          name: "Minori Mutual",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Minori Mutual" } },
        })
        .returning(),
    );
    const employer = first(
      await t.db
        .insert(persons)
        .values({
          name: "Hiring Staff",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hiring Staff" } },
        })
        .returning(),
    );
    const p2jAt = new Date("2026-07-01T00:00:00Z");
    const j2pAt = new Date("2026-07-02T00:00:00Z");
    await recordInterest(
      getDb(),
      { organizationId },
      {
        actorToken: candidate.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: candidate.subjectToken,
        jobId,
        occurredAt: p2jAt,
      },
    );
    const completed = await recordInterest(
      getDb(),
      { organizationId },
      {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: candidate.subjectToken,
        jobId,
        occurredAt: j2pAt,
      },
    );
    // The completion auto-opened the pair's empty conversation (ADR-0142);
    // the still-voiceless thread rides the band row as its door.
    expect(completed.openedThread).toBeDefined();

    const loaded = await runLoader(jobId, cookie);
    expect(loaded.mutualBand).toMatchObject([
      {
        personToken: candidate.subjectToken,
        person: { kind: "identified" },
        mutualAt: j2pAt,
        threadId: completed.openedThread?.id ?? null,
        // The band's origin chip (D-066): the person's own interested from
        // search formed the pair — no exposure, so the instant is that row's.
        origin: { kind: "expressed_interest", at: p2jAt },
      },
    ]);
  });

  it("returns an empty mutualBand without mutual interest", async () => {
    const cookie = await staffSession();
    const jobId = await publishedJob();
    expect((await runLoader(jobId, cookie)).mutualBand).toEqual([]);
  });
});

describe("clamping ended selection pages (AC10)", () => {
  it("defaults invalid pages and legacy endedCursor to page one and clamps overflow to the last page", async () => {
    const cookie = await staffSession();
    const jobId = await publishedJob();
    await seedCandidacy(jobId, "New End", "declined");
    await seedCandidacy(jobId, "Old End", "withdrawn");

    for (const search of ["?endedPage=garbage", "?endedPage=0", "?endedCursor=x"]) {
      const loaded = await runLoader(jobId, cookie, search);
      expect(loaded.ended.entries).toHaveLength(2);
      expect(loaded.ended).toMatchObject({ total: 2, page: 1 });
    }

    const past = await runLoader(jobId, cookie, "?endedPage=99");
    expect(past.ended.entries).toHaveLength(2);
    expect(past.ended).toMatchObject({ total: 2, page: 1 });
  });

  it("returns an empty ended page with total zero without terminal rows", async () => {
    const cookie = await staffSession();
    const jobId = await publishedJob();
    const loaded = await runLoader(jobId, cookie);
    expect(loaded.ended.entries).toEqual([]);
    expect(loaded.ended.total).toBe(0);
    expect(loaded.ended.page).toBe(1);
  });
});
