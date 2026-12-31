import {
  type AnyDb,
  ASSESSMENT_RUN_LOCALE,
  assessmentInputDigest,
  privateConditionsDigest,
  candidateJobAssessments,
  candidateStandingDelegations,
  closeDb,
  consentRecords,
  disclosureEvents,
  getCandidateJobAssessment,
  impressions,
  jobs,
  listConversationsForPerson,
  llmSpendLedger,
  organizations,
  orgMemberships,
  type Person,
  persons,
  recordAgentActivityEventsIfNew,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  recordingDb,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { recordLaneLatency } from "@matchwire/observability/lane-latency";
import type { CandidateProfile, JobPosting } from "@matchwire/schema";
import {
  OPEN_THREAD_INPUT_VERSION,
  assessJobAgainstFrame,
  buildAssessmentMaterials,
  detectUnansweredRequirements,
  frameFromProfile,
  jobPostingSchema,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { runOnce } from "graphile-worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CANDIDATE_AGENT_ASSESS_TASK,
  type CandidateAgentAssessDeps,
  MAX_ASSESSMENTS_PER_PERSON_PER_RUN,
  runCandidateAgentAssess,
} from "./candidate-agent-assess";
import { candidatePrivateConditions, openThread, postMessage, recordInterest } from "@matchwire/db";
import { taskList } from "./tasks";
import { expectQueueDrained } from "./testing/queue-drain";

// The observation seam is mocked so the latency records are ASSERTABLE calls;
// the seam→span half is covered in `@matchwire/observability`'s own tests.
vi.mock("@matchwire/observability/lane-latency", () => ({ recordLaneLatency: vi.fn() }));

/** An occupation row's number (the reference every frame predicate counts on — ADR-0237). */
const OCCUPATION = "00000000-0000-4000-8000-000000000804";
const NOW = new Date("2026-07-26T02:00:00Z");
const ONBOARDED = new Date("2026-07-01T00:00:00Z");

let t: TestDb;
let savedDatabaseUrl: string | undefined;
let organizationId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
  await closeDb();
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

async function seedPerson(
  overrides: {
    mobility?: string | null;
    sideJobDesire?: string;
    onboardedAt?: Date | null;
    name?: string;
    work?: unknown[];
    summary?: string | null;
    education?: unknown[];
    skills?: unknown[];
    desires?: Record<string, unknown>;
  } = {},
): Promise<Person> {
  const name = overrides.name ?? "Taro Candidate";
  // Work and summary are present by default. Tests can remove both for a truly
  // empty profile or retain another section to model an early-career candidate.
  const resume: Record<string, unknown> = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: {
      name,
      ...(overrides.summary === null
        ? {}
        : { summary: overrides.summary ?? "Seven years in payments." }),
    },
    work: overrides.work ?? [{ name: "Payments Ltd.", position: "Engineer" }],
    ...(overrides.education === undefined ? {} : { education: overrides.education }),
    ...(overrides.skills === undefined ? {} : { skills: overrides.skills }),
    ...(overrides.desires ?? DESIRES),
  };
  if (overrides.mobility !== null) resume.mobility = overrides.mobility ?? "actively_looking";
  if (overrides.sideJobDesire !== undefined) resume.sideJobDesire = overrides.sideJobDesire;
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: resume as unknown as CandidateProfile,
        onboardedAt: overrides.onboardedAt === undefined ? ONBOARDED : overrides.onboardedAt,
      })
      .returning(),
  );
}

const IN_FRAME: Partial<JobPosting> = {
  occupations: [{ id: OCCUPATION, name: "Engineer" }],
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 8_000_000, unit: "YEAR" },
  remote: "hybrid",
} as Partial<JobPosting>;

async function seedJob(overrides: Partial<JobPosting> = IN_FRAME, title = "Founding Engineer") {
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
          hiringOrganization: { name: "matchwire" },
          ...overrides,
        } as JobPosting,
        publishedAt: new Date("2026-07-10T00:00:00Z"),
      })
      .returning(),
  ).id;
}

/** Put the pair on slice ①'s ledger — the supply this run reads. */
async function supply(
  person: Person,
  jobId: string,
  occurredAt = new Date("2026-07-26T01:00:00Z"),
): Promise<void> {
  await recordAgentActivityEventsIfNew(t.db as AnyDb, context(), [
    { personId: person.id, kind: "frame_matched", jobId, occurredAt, provenance: "inferred" },
  ]);
}

/** The run's one injectable: its clock. */
const at = (now: Date): CandidateAgentAssessDeps => ({ now: () => now });

const rows = async () => await t.db.select().from(candidateJobAssessments);
/**
 * The key set of a row this run writes, pinned by identity on the STORED body: a further key under any name
 * turns this red.
 */
const ASSESSMENT_ROW_KEYS = ["gaps", "unanswered"];
const storedKeys = async () =>
  (await rows()).map((row) => Object.keys(row.payload as object).sort());

describe("who the run assesses (AC9)", () => {
  it("a dormant person gets no row", async () => {
    const jobId = await seedJob();
    for (const [name, mobility, onboardedAt] of [
      ["Dormant A", "not_looking", ONBOARDED],
      ["Dormant B", null, ONBOARDED],
      ["No material", "actively_looking", null],
    ] as const) {
      const person = await seedPerson({ name, mobility, onboardedAt });
      await supply(person, jobId);
    }

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    expect(result.running).toBe(0);
    expect(result.assessed).toBe(0);
    expect(await rows()).toHaveLength(0);
  });

  it("skips assessment for people without location preferences", async () => {
    const jobId = await seedJob();
    const person = await seedPerson({
      name: "No location",
      desires: { ...DESIRES, desiredLocations: undefined },
    });
    await supply(person, jobId);

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    expect(result.running).toBe(0);
    expect(result.assessed).toBe(0);
    expect(await rows()).toHaveLength(0);
  });

  it("side_job_only skips stale out-of-scope jobs and assesses eligible jobs", async () => {
    const person = await seedPerson({
      name: "Side work only",
      mobility: "not_looking",
      sideJobDesire: "open",
    });
    const accepting = await seedJob(
      { ...IN_FRAME, sideJobAcceptance: { available: true } } as Partial<JobPosting>,
      "Side work allowed",
    );
    const leftover = await seedJob(IN_FRAME, "Legacy aggregate view");
    await supply(person, leftover);
    await supply(person, accepting);

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    expect(result.running).toBe(1);
    expect(result.assessed).toBe(1);
    expect(result.skipped).toBe(1);
    const persisted = await rows();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.jobId).toBe(accepting);
  });

  it("a new graduate with education and zero work entries is assessed", async () => {
    const jobId = await seedJob();
    const person = await seedPerson({
      name: "Graduate Candidate",
      work: [],
      summary: null,
      education: [
        { institution: "University of Tokyo", area: "Computer science", provenance: "provided" },
      ],
    });
    await supply(person, jobId);

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    expect(result.running).toBe(1);
    expect(result.assessed).toBe(1);
    expect(await rows()).toHaveLength(1);
  });

  it("a truly empty profile gets no row", async () => {
    const jobId = await seedJob();
    const person = await seedPerson({ name: "No information", work: [], summary: null });
    await supply(person, jobId);

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    expect(result.running).toBe(0);
    expect(result.assessed).toBe(0);
    expect(await rows()).toHaveLength(0);
  });
});

describe("the night after an assessment", () => {
  async function seedAssessment() {
    const person = await seedPerson();
    await supply(person, await seedJob());
    await runCandidateAgentAssess(t.db as AnyDb, at(NOW));
    const stored = first(await rows());
    expect(stored.inputDigest).toMatch(/^[0-9a-f]{64}$/);
    return { person, stored };
  }
  const NEXT_NIGHT = new Date("2026-07-27T02:00:00Z");

  it("skips the pair and leaves the row as it is when its inputs did not move (A2)", async () => {
    const { stored } = await seedAssessment();

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NEXT_NIGHT));

    expect(result).toMatchObject({ skipped: 1, assessed: 0 });
    expect(await rows()).toEqual([stored]);
  });

  it("rebuilds when only the occupation comparison changes", async () => {
    const { stored } = await seedAssessment();
    // Posting occupations affect the comparison but are absent from the materials.
    await t.db
      .update(jobs)
      .set({ posting: sql`${jobs.posting} - 'occupations'` })
      .where(eq(jobs.id, stored.jobId));

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NEXT_NIGHT));
    expect(result).toMatchObject({ skipped: 0, assessed: 1 });
    const rebuilt = first(await rows());
    expect(rebuilt.id).toBe(stored.id);
    expect(rebuilt.payload).toEqual(stored.payload);
    expect(rebuilt.inputDigest).not.toBe(stored.inputDigest);
    expect(rebuilt.generatedAt).toEqual(NEXT_NIGHT);
  });

  it("rebuilds the row under a plain digest when its inputs moved (A2)", async () => {
    const { person, stored } = await seedAssessment();
    const resume = person.resume as CandidateProfile;
    await t.db
      .update(persons)
      .set({
        resume: { ...resume, basics: { ...resume.basics, summary: "Eight years in payments." } },
      })
      .where(eq(persons.id, person.id));

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NEXT_NIGHT));

    expect(result).toMatchObject({ skipped: 0, assessed: 1 });
    const rebuilt = first(await rows());
    expect(rebuilt.id).toBe(stored.id);
    expect(rebuilt.inputDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(rebuilt.inputDigest).not.toBe(stored.inputDigest);
    expect(rebuilt.generatedAt).toEqual(NEXT_NIGHT);
  });
});

describe("the unanswered record", () => {
  it("records a requirement absence, re-assesses when ONLY the posting's requirements change, and skips when nothing changed (AC5)", async () => {
    const person = await seedPerson();
    // The posting asks for both a skill and a certificate. Only the certificate section is
    // empty.
    const jobId = await seedJob({
      ...IN_FRAME,
      skillRequirements: [{ name: "Go", necessity: "required" }],
      certificationRequirements: [{ name: "IT Fundamentals" }],
    } as Partial<JobPosting>);
    await supply(person, jobId);

    await runCandidateAgentAssess(t.db as AnyDb, at(NOW));
    const afterFirst = await getCandidateJobAssessment(t.db as AnyDb, {
      personId: person.id,
      jobId,
    });
    expect(afterFirst?.payload.unanswered).toEqual([
      { kind: "requirement", axis: "certification", name: null, sectionId: "certificates" },
    ]);

    // Unchanged inputs ⇒ the short-circuit holds: generatedAt and the record stay put.
    const before = await rows();
    const secondResult = await runCandidateAgentAssess(
      t.db as AnyDb,
      at(new Date("2026-07-27T02:00:00Z")),
    );
    expect(secondResult.skipped).toBe(1);
    expect(await rows()).toEqual(before);

    // A requirement-only posting edit moves NO material (requirement axes are not materials), yet the
    // digest moves and the pair re-assesses — R4's whole point.
    const [row] = await t.db.select({ posting: jobs.posting }).from(jobs).where(eq(jobs.id, jobId));
    await t.db
      .update(jobs)
      .set({
        posting: {
          ...(row?.posting as JobPosting),
          educationRequirement: { minLevel: "bachelor" },
        },
      })
      .where(eq(jobs.id, jobId));
    const third = await runCandidateAgentAssess(
      t.db as AnyDb,
      at(new Date("2026-07-28T02:00:00Z")),
    );
    expect(third.assessed).toBe(1);
    const afterThird = await getCandidateJobAssessment(t.db as AnyDb, {
      personId: person.id,
      jobId,
    });
    // Posting-axis order: education precedes certifications (the UNANSWERED_REQUIREMENT_AXES walk).
    expect(afterThird?.payload.unanswered).toEqual([
      { kind: "requirement", axis: "education", name: null, sectionId: "education" },
      { kind: "requirement", axis: "certification", name: null, sectionId: "certificates" },
    ]);
  });

  it("writing the answer settles the record on the next run (AC6)", async () => {
    const person = await seedPerson();
    const jobId = await seedJob({
      ...IN_FRAME,
      certificationRequirements: [{ name: "IT Fundamentals" }],
    } as Partial<JobPosting>);
    await supply(person, jobId);

    await runCandidateAgentAssess(t.db as AnyDb, at(NOW));
    const before = await getCandidateJobAssessment(t.db as AnyDb, {
      personId: person.id,
      jobId,
    });
    expect(before?.payload.unanswered).toHaveLength(1);

    const [personRow] = await t.db
      .select({ resume: persons.resume })
      .from(persons)
      .where(eq(persons.id, person.id));
    await t.db
      .update(persons)
      .set({
        resume: {
          ...(personRow?.resume as CandidateProfile),
          certificates: [{ name: "IT Fundamentals", provenance: "provided" }],
        } as CandidateProfile,
      })
      .where(eq(persons.id, person.id));

    await runCandidateAgentAssess(t.db as AnyDb, at(new Date("2026-07-27T02:00:00Z")));
    const after = await getCandidateJobAssessment(t.db as AnyDb, {
      personId: person.id,
      jobId,
    });
    expect(after?.payload.unanswered).toEqual([]);
  });
});

describe("the pairs a fill-in suggestion comes from are read first", () => {
  const GO_FLOOR = {
    ...IN_FRAME,
    skillRequirements: [
      { name: "Go", necessity: "required", minProficiency: { scale: "mw7", level: 4 } },
    ],
  } as Partial<JobPosting>;
  const DAY = 24 * 60 * 60 * 1000;
  const night = (days: number) => new Date(NOW.getTime() + days * DAY);

  /** `count` pairs on the ledger, oldest fact first in array order; the LAST one is built from `last`. */
  async function seedSupply(person: Person, count: number, last: Partial<JobPosting> = IN_FRAME) {
    const jobIds: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const jobOverrides = index === count - 1 ? last : IN_FRAME;
      const jobId = await seedJob(jobOverrides, `Job ${index}`);
      jobIds.push(jobId);
      await supply(person, jobId, new Date(Date.UTC(2026, 6, 20, 0, index)));
    }
    return jobIds;
  }

  async function runAt(days: number) {
    return { result: await runCandidateAgentAssess(t.db as AnyDb, at(night(days))) };
  }

  /** Move EVERY pair's digest the way a real save does: the self-introduction is a material of all of them. */
  async function rewriteProfile(person: Person, patch: Record<string, unknown>) {
    const [row] = await t.db
      .select({ resume: persons.resume })
      .from(persons)
      .where(eq(persons.id, person.id));
    const resume = row?.resume as CandidateProfile;
    await t.db
      .update(persons)
      .set({
        resume: {
          ...resume,
          basics: {
            ...resume.basics,
            summary: "Eight years in payments. I build infrastructure in Go.",
          },
          ...patch,
        } as CandidateProfile,
      })
      .where(eq(persons.id, person.id));
  }

  const generatedAtByJob = async () =>
    new Map((await rows()).map((row) => [row.jobId, row.generatedAt.toISOString()]));

  it("the posting that asked for a proficiency is re-read in the FIRST pass after the person wrote it, inside the same stride of 10 (AC10)", async () => {
    const person = await seedPerson({ skills: [{ name: "Go" }] });
    const jobIds = await seedSupply(person, 12, GO_FLOOR);
    const asking = jobIds[11] as string;
    // Two nights assess all twelve; only the twelfth — the longest wait in the oldest-first order — asks.
    expect((await runAt(0)).result.assessed).toBe(10);
    expect((await runAt(1)).result.assessed).toBe(2);
    const recorded = await getCandidateJobAssessment(t.db as AnyDb, {
      personId: person.id,
      jobId: asking,
    });
    expect(recorded?.payload.unanswered).toEqual([
      { kind: "requirement", axis: "skill_proficiency", name: "Go", sectionId: "proficiency" },
    ]);

    // The person writes the proficiency (and the same save rewrites their introduction, so all twelve
    // digests move and the stride is contested).
    await rewriteProfile(person, {
      skills: [{ name: "Go", proficiency: { scale: "mw7", level: 5 } }],
    });
    const { result } = await runAt(2);

    expect(result.assessed).toBe(MAX_ASSESSMENTS_PER_PERSON_PER_RUN);
    const settled = await getCandidateJobAssessment(t.db as AnyDb, {
      personId: person.id,
      jobId: asking,
    });
    expect(settled?.payload.unanswered).toEqual([]);
    expect(settled?.generatedAt).toEqual(night(2));
    // The stride did not grow: the two pairs at the tail of the old order wait for the next pass.
    const generated = await generatedAtByJob();
    expect(generated.get(jobIds[9] as string)).toBe(night(0).toISOString());
    expect(generated.get(jobIds[10] as string)).toBe(night(1).toISOString());
  });

  it("a fact-source pair whose digest did not move is skipped for free and visited ONCE (AC11)", async () => {
    const person = await seedPerson({ skills: [{ name: "Go" }] });
    await seedSupply(person, 3, GO_FLOOR);
    expect((await runAt(0)).result.assessed).toBe(3);

    const { result } = await runAt(1);

    // Three pairs, three skips: the asking pair is not counted a second time by the oldest-first walk.
    expect(result.skipped).toBe(3);
    expect(result.assessed).toBe(0);
  });

  it("with more fact-source rows than the stride, the ten longest-waiting by generated_at go first (AC11)", async () => {
    // No skills section at all ⇒ every row records the `skills` gap ⇒ all eleven rows are fact sources.
    const person = await seedPerson();
    const jobIds = await seedSupply(person, 11);
    expect((await runAt(0)).result.assessed).toBe(10);
    expect((await runAt(1)).result.assessed).toBe(1);
    // Invert the two orders: the ledger's OLDEST pair becomes the most recently generated row, so the
    // two orders disagree about exactly which pair is left out.
    await t.db
      .update(candidateJobAssessments)
      .set({ generatedAt: night(1.5) })
      .where(eq(candidateJobAssessments.jobId, jobIds[0] as string));

    await rewriteProfile(person, {});
    const { result } = await runAt(2);

    expect(result.assessed).toBe(MAX_ASSESSMENTS_PER_PERSON_PER_RUN);
    const generated = await generatedAtByJob();
    expect(generated.get(jobIds[0] as string)).toBe(night(1.5).toISOString());
    for (const jobId of jobIds.slice(1)) expect(generated.get(jobId)).toBe(night(2).toISOString());
  });

  it("a person with no fact-source row keeps today's order — the ledger's oldest ten (AC11)", async () => {
    const person = await seedPerson({ skills: [{ name: "Go" }] });
    const jobIds = await seedSupply(person, 12);
    expect((await runAt(0)).result.assessed).toBe(10);
    expect((await runAt(1)).result.assessed).toBe(2);

    await rewriteProfile(person, {});
    const { result } = await runAt(2);

    expect(result.assessed).toBe(MAX_ASSESSMENTS_PER_PERSON_PER_RUN);
    const generated = await generatedAtByJob();
    for (const jobId of jobIds.slice(0, 10))
      expect(generated.get(jobId)).toBe(night(2).toISOString());
    for (const jobId of jobIds.slice(10)) expect(generated.get(jobId)).toBe(night(1).toISOString());
  });
});

describe("the ceiling (AC8, AC10)", () => {
  it("makes progress into the tail on the next run — a skipped pair does not re-block the window", async () => {
    const person = await seedPerson();
    const jobIds: string[] = [];
    for (let index = 0; index < MAX_ASSESSMENTS_PER_PERSON_PER_RUN + 5; index += 1) {
      const jobId = await seedJob(IN_FRAME, `Job ${index}`);
      jobIds.push(jobId);
      await supply(person, jobId);
    }

    const firstRun = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));
    expect(firstRun.assessed).toBe(MAX_ASSESSMENTS_PER_PERSON_PER_RUN);

    // Night two: the first ten short-circuit on their digest, and the run reaches the five that waited.
    const secondRun = await runCandidateAgentAssess(
      t.db as AnyDb,
      at(new Date("2026-07-27T02:00:00Z")),
    );

    expect(secondRun.skipped).toBe(MAX_ASSESSMENTS_PER_PERSON_PER_RUN);
    expect(secondRun.assessed).toBe(5);
    expect(await rows()).toHaveLength(MAX_ASSESSMENTS_PER_PERSON_PER_RUN + 5);
    // Every pair the person was supplied is now assessed — nothing is stranded behind the ceiling.
    const assessedJobIds = new Set((await rows()).map((row) => row.jobId));
    expect([...jobIds].every((jobId) => assessedJobIds.has(jobId))).toBe(true);
  });

  it("never stops the run on a service-wide count: 21 running people × a full stride all get assessed", async () => {
    // 21 × 10 = 210 pairs, past the 200 the retired run-wide ceiling used to cut at. The ONLY thing that
    // bounds the walk is each person's own stride, so the natural total is exactly what lands.
    const people = [];
    for (let index = 0; index < 21; index += 1) {
      people.push(await seedPerson({ name: `Candidate ${index}` }));
    }
    for (let index = 0; index < MAX_ASSESSMENTS_PER_PERSON_PER_RUN; index += 1) {
      const jobId = await seedJob(IN_FRAME, `Job ${index}`);
      for (const person of people) await supply(person, jobId);
    }

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    const naturalTotal = people.length * MAX_ASSESSMENTS_PER_PERSON_PER_RUN;
    expect(naturalTotal).toBeGreaterThan(200);
    expect(result.running).toBe(people.length);
    expect(result.assessed).toBe(naturalTotal);
    expect(await rows()).toHaveLength(naturalTotal);
  });

  it("a pair with an `outside` axis is still assessed and carries the same key set, like every other pair", async () => {
    const person = await seedPerson();
    // Salary below the person's floor ⇒ the salary axis is `outside`.
    const jobId = await seedJob(
      {
        ...IN_FRAME,
        baseSalary: { currency: "JPY", min: 3_000_000, max: 4_000_000, unit: "YEAR" },
      },
      "Below the floor",
    );
    await supply(person, jobId);

    await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    const stored = await getCandidateJobAssessment(t.db as AnyDb, {
      personId: person.id,
      jobId,
    });
    const posting = jobPostingSchema.parse(
      first(await t.db.select().from(jobs).where(eq(jobs.id, jobId))).posting,
    );
    const profile = person.resume as CandidateProfile;
    const frame = frameFromProfile(profile);
    const verdicts = assessJobAgainstFrame(posting, frame);
    expect(verdicts.salary).toBe("outside");
    const { materials, gaps } = buildAssessmentMaterials({
      posting,
      profile,
      frame,
      locale: ASSESSMENT_RUN_LOCALE,
    });
    expect(stored?.inputDigest).toBe(
      assessmentInputDigest(
        materials,
        gaps,
        ASSESSMENT_RUN_LOCALE,
        verdicts,
        detectUnansweredRequirements(posting, profile),
        privateConditionsDigest([]),
      ),
    );
    expect(await storedKeys()).toEqual([ASSESSMENT_ROW_KEYS]);
  });
});

/** A company-first, unanswered chat on this exact pair. */
async function seedConversationScene(person: Person, jobId: string): Promise<void> {
  const sender = first(
    await t.db
      .insert(persons)
      .values({
        name: "Hana Recruiter",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hana Recruiter" },
        } as unknown as CandidateProfile,
      })
      .returning(),
  );
  await t.db.insert(orgMemberships).values({ organizationId, personId: sender.id, role: "admin" });
  // Composed out of the chokes (ADR-0135): the job-subject thread with both
  // participants, the employer's first message (whose publish emits the
  // message_received delivery), and the sender's job→person `offered` verb.
  const thread = await openThread(t.db as AnyDb, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: person.id, role: "candidate" },
      { personId: sender.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db as AnyDb,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: sender.id,
      body: "I noticed your experience in payments and would like to talk.",
    },
    "employer",
  );
  await seedEngineExposure(t.db, context(), { personToken: person.subjectToken, jobId });
  await recordInterest(t.db as AnyDb, context(), {
    actorToken: sender.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: person.subjectToken,
    jobId,
  });
}

describe("the assessment never reads a chat", () => {
  /**
   * The thread-list select inside `listConversationsForPerson`. A zero count alone would pass vacuously once
   * the statement's shape drifted away from this fragment, so the test below issues the read itself afterwards
   * on the same recorder and expects exactly one match: the fragment is proven live in the run that counts zero.
   */
  const CONVERSATION_LIST_READ = 'from "threads" inner join "thread_participants"';

  it("a company-first chat on the pair is never read (AC1)", async () => {
    const person = await seedPerson();
    const jobId = await seedJob();
    await supply(person, jobId);
    // The company wrote first, the person said nothing.
    await seedConversationScene(person, jobId);

    const { db, queries } = recordingDb(t.pool);
    const result = await runCandidateAgentAssess(db, at(NOW));

    expect(result.assessed).toBe(1);
    // The recorder saw the walk's own reads, and none of them was the thread list.
    expect(queries.some((query) => query.includes('from "candidate_job_assessments"'))).toBe(true);
    expect(queries.filter((query) => query.includes(CONVERSATION_LIST_READ))).toHaveLength(0);
    // The positive control: the thread-list read matches the fragment exactly once.
    const threads = await listConversationsForPerson(db, person.id);
    expect(threads).toHaveLength(1);
    expect(queries.filter((query) => query.includes(CONVERSATION_LIST_READ))).toHaveLength(1);
  });

  it("the written record carries the posting's requirement facts only — never a question stub (AC2)", async () => {
    const person = await seedPerson();
    const jobId = await seedJob({
      ...IN_FRAME,
      certificationRequirements: [{ name: "IT Fundamentals" }],
    } as Partial<JobPosting>);
    await supply(person, jobId);
    await seedConversationScene(person, jobId);

    await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    const stored = await getCandidateJobAssessment(t.db as AnyDb, {
      personId: person.id,
      jobId,
    });
    expect(stored?.payload.unanswered).toEqual([
      { kind: "requirement", axis: "certification", name: null, sectionId: "certificates" },
    ]);
  });
});

describe("the assessment never drafts a reply and the row carries no draft key", () => {
  it("the key set is exactly the assessment's own keys for an unanswered company-first chat", async () => {
    const person = await seedPerson();
    const jobId = await seedJob();
    await supply(person, jobId);
    await seedConversationScene(person, jobId);

    await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    expect(await storedKeys()).toEqual([ASSESSMENT_ROW_KEYS]);
  });
});

describe("the conditions component of the input digest", () => {
  // Raw row writes — production writes go only through the private-conditions choke verbs.
  async function setPrivateConditionRows(personId: string, texts: readonly string[]) {
    await t.db
      .delete(candidatePrivateConditions)
      .where(eq(candidatePrivateConditions.personId, personId));
    for (const [position, text] of texts.entries()) {
      await t.db.insert(candidatePrivateConditions).values({
        personId,
        text,
        position,
        classification: "subjective",
        enabled: true,
        rule: null,
      });
    }
  }

  it("a conditions edit re-runs the pair — the rows+rules digest rides the ONE input digest", async () => {
    const person = await seedPerson();
    await setPrivateConditionRows(person.id, ["Accept up to 10 million in entertainment"]);
    const jobId = await seedJob();
    await supply(person, jobId);
    expect((await runCandidateAgentAssess(t.db as AnyDb, at(NOW))).assessed).toBe(1);

    // Unchanged conditions short-circuit tomorrow's run entirely.
    const idle = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));
    expect(idle).toMatchObject({ skipped: 1, assessed: 0 });

    // An edited row (same shape as a switch flip: the canonical tuple moves) re-assesses the pair.
    await setPrivateConditionRows(person.id, ["No foreign-owned companies"]);
    const second = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));
    expect(second.assessed).toBe(1);
  });
});

describe("what the run must not touch (AC14)", () => {
  it("changes no consent, disclosure, delegation or impression row", async () => {
    const person = await seedPerson();
    const jobId = await seedJob();
    await supply(person, jobId);

    const before = {
      persons: await t.db.select().from(persons),
      consents: await t.db.select().from(consentRecords),
      disclosures: await t.db.select().from(disclosureEvents),
      delegations: await t.db.select().from(candidateStandingDelegations),
      impressions: await t.db.select().from(impressions),
    };

    await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    expect(await t.db.select().from(persons)).toEqual(before.persons);
    expect(await t.db.select().from(consentRecords)).toEqual(before.consents);
    expect(await t.db.select().from(disclosureEvents)).toEqual(before.disclosures);
    expect(await t.db.select().from(candidateStandingDelegations)).toEqual(before.delegations);
    // ADR-0072: `shown` is true only when something was SHOWN — a background run shows nothing.
    expect(await t.db.select().from(impressions)).toHaveLength(before.impressions.length);
    // …and the run really did do its work.
    expect(await rows()).toHaveLength(1);
  });
});

describe("agent:candidate_assess wiring (AC26)", () => {
  it("completes one real worker pass through the production task list", async () => {
    const person = await seedPerson();
    await supply(person, await seedJob());
    await t.db.execute(
      sql`SELECT graphile_worker.add_job(${CANDIDATE_AGENT_ASSESS_TASK}, run_at => now())`,
    );

    await runOnce({ connectionString: t.url, concurrency: 1 }, taskList);

    await expectQueueDrained(t.db);
  });
});

describe("the row is written without a model", () => {
  it("stores only gaps and unanswered facts and spends nothing", async () => {
    const person = await seedPerson();
    const jobId = await seedJob({
      ...IN_FRAME,
      certificationRequirements: [{ name: "IT Fundamentals" }],
    } as Partial<JobPosting>);
    await supply(person, jobId);

    await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    const row = first(await rows());
    expect(row.payload).toEqual({
      gaps: ["skills", "languages", "education", "certificates"],
      unanswered: [
        { kind: "requirement", axis: "certification", name: null, sectionId: "certificates" },
      ],
    });
    const stored = await t.db.execute(
      sql`SELECT to_jsonb(a) AS body FROM candidate_job_assessments a`,
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.body).not.toHaveProperty("model_id");
    expect(await t.db.select().from(llmSpendLedger)).toEqual([]);
  });
});

describe("onboarding_to_first_assessment observations", () => {
  beforeEach(() => {
    vi.mocked(recordLaneLatency).mockClear();
  });

  it("an onboarded person's FIRST assessment records once — several pairs in one run still record once", async () => {
    const person = await seedPerson({ name: "Taro Initial" });
    const jobA = await seedJob(IN_FRAME, "Job A");
    const jobB = await seedJob(IN_FRAME, "Job B");
    await supply(person, jobA);
    await supply(person, jobB);

    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    expect(result.assessed).toBe(2);
    expect(recordLaneLatency).toHaveBeenCalledExactlyOnceWith("onboarding_to_first_assessment", {
      eventAt: ONBOARDED,
      outcomeAt: NOW,
    });
  });

  it("a person who already holds an assessment row records NOTHING on later passes", async () => {
    const person = await seedPerson({ name: "Hana Reassessment" });
    const jobA = await seedJob(IN_FRAME, "Previously assessed job");
    await supply(person, jobA);
    await runCandidateAgentAssess(t.db as AnyDb, at(NOW));
    vi.mocked(recordLaneLatency).mockClear();

    const jobB = await seedJob(IN_FRAME, "Follow-up assessment job");
    await supply(person, jobB);
    const result = await runCandidateAgentAssess(t.db as AnyDb, at(NOW));

    expect(result.assessed).toBe(1);
    expect(recordLaneLatency).not.toHaveBeenCalled();
  });
});
