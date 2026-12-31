import { randomUUID } from "node:crypto";
import {
  agentActivityEvents,
  candidacies,
  candidateJobAssessments,
  delegationConsumptions,
  getCandidateJobAssessment,
  grantStandingDelegation,
  jobs,
  llmSpendLedger,
  messages,
  organizations,
  type Person,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type JobPosting,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type CandidateAgentAssessDeps, runCandidateAgentAssess } from "./candidate-agent-assess";
import { runCandidateAgentPersonCycle } from "./candidate-agent-person-cycle";

/** An occupation row's number (the reference every frame predicate counts on — ADR-0237). */
const OCCUPATION = "00000000-0000-4000-8000-000000001512";
const NOW = new Date("2026-07-26T04:00:00Z");
const ONBOARDED = new Date("2026-07-01T00:00:00Z");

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

/**
 * Every material axis present, so the REAL projection records no gaps — the
 * cycle writes a genuinely eligible ② row.
 */
const FULL_MATERIAL = {
  work: [
    {
      name: "Payments Ltd.",
      position: "Software Engineer",
      startDate: "2019-04-01",
      summary: "Payment infrastructure design and operations.",
    },
  ],
  skills: [{ name: "TypeScript" }],
  languages: [{ language: "ja", fluency: "native" }],
  education: [
    { institution: "University of Tokyo", area: "Computer science", studyType: "Bachelor degree" },
  ],
  certificates: [{ name: "IT Fundamentals" }],
};

async function seedPerson(
  overrides: { name?: string; mobility?: string | null; onboardedAt?: Date | null } = {},
): Promise<Person> {
  const name = overrides.name ?? "Taro Candidate";
  const resume: Record<string, unknown> = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name, summary: "Seven years in payments." },
    ...FULL_MATERIAL,
    ...DESIRES,
  };
  if (overrides.mobility !== null) resume.mobility = overrides.mobility ?? "actively_looking";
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

/** In-frame on every axis (employment unset = no condition) against {@link DESIRES}. */
const IN_FRAME: Partial<JobPosting> = {
  occupations: [{ id: OCCUPATION, name: "Engineer" }],
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 8_000_000, unit: "YEAR" },
  remote: "hybrid",
} as Partial<JobPosting>;

async function seedJob(): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Hiring an engineer to design and run payment infrastructure.",
          hiringOrganization: { name: "matchwire" },
          ...IN_FRAME,
        } as JobPosting,
        publishedAt: new Date("2026-07-10T00:00:00Z"),
      })
      .returning(),
  ).id;
}

const deps: CandidateAgentAssessDeps = { now: () => NOW };

const activityRows = () => t.db.select().from(agentActivityEvents);
const assessmentRows = () => t.db.select().from(candidateJobAssessments);
const candidacyRows = () => t.db.select().from(candidacies);
const consumptionRows = () => t.db.select().from(delegationConsumptions);
const messageRows = () => t.db.select().from(messages);

describe("silences (AC3/AC4)", () => {
  it("a no-run person's cycle writes not one row (AC3)", async () => {
    const person = await seedPerson({ mobility: "not_looking" });
    await seedJob();

    const result = await runCandidateAgentPersonCycle(t.db, { personId: person.id }, deps);

    expect(result.found).toBe(true);
    expect(result.running).toBe(false);
    expect(await activityRows()).toHaveLength(0);
    expect(await assessmentRows()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
    expect(await messageRows()).toHaveLength(0);
  });

  it("a vanished person's cycle completes quietly — no rows, no retry-shaped throw (AC4)", async () => {
    await seedJob();

    const result = await runCandidateAgentPersonCycle(t.db, { personId: randomUUID() }, deps);

    expect(result.found).toBe(false);
    expect(result.running).toBe(false);
    expect(await activityRows()).toHaveLength(0);
    expect(await assessmentRows()).toHaveLength(0);
  });
});

describe("the single-person vertical pass (AC5)", () => {
  it("scan→assess→execute in ONE cycle: ledger rows and the assessment land; the execute stage applies nothing and files nothing", async () => {
    const person = await seedPerson();
    // The coordinator's one delegation is live, so the execute stage walks
    // the person — and still has no application to carry.
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    const jobId = await seedJob();

    const result = await runCandidateAgentPersonCycle(t.db, { personId: person.id }, deps);

    expect(result.found).toBe(true);
    expect(result.running).toBe(true);
    // Scan stage: both funnel stages on the ledger for the pair.
    const kinds = (await activityRows())
      .filter((row) => row.personToken === person.subjectToken && row.jobId === jobId)
      .map((row) => row.kind)
      .sort();
    expect(kinds).toEqual(["considered", "frame_matched"]);
    // Assess stage: one row, stamped with the cycle's clock.
    expect(result.assess.assessed).toBe(1);
    const assessment = await getCandidateJobAssessment(t.db, { personId: person.id, jobId });
    expect(assessment?.generatedAt).toEqual(NOW);
    // Execute stage: walked as delegated, yet applying is the person's own
    // act — no candidacy, no consumption row, no consult filed.
    expect(result.execute.running).toBe(1);
    expect(result.execute.delegated).toBe(1);
    expect(result.execute.slots).toEqual({ executed: 0, skipped: 0 });
    expect(await candidacyRows()).toHaveLength(0);
    expect(await consumptionRows()).toHaveLength(0);
  });
});

describe("the daily walk passes cycled work through (AC6)", () => {
  it("after a cycle, the assess walk counts the pair skipped: generatedAt unchanged", async () => {
    const person = await seedPerson();
    const jobId = await seedJob();
    await runCandidateAgentPersonCycle(t.db, { personId: person.id }, deps);
    const before = await getCandidateJobAssessment(t.db, { personId: person.id, jobId });
    expect(before).not.toBeNull();

    const walk = await runCandidateAgentAssess(t.db, deps);

    expect(walk.skipped).toBe(1);
    expect(walk.assessed).toBe(0);
    const after = await getCandidateJobAssessment(t.db, { personId: person.id, jobId });
    expect(after?.generatedAt).toEqual(before?.generatedAt);
    expect(after?.inputDigest).toBe(before?.inputDigest);
  });
});

describe("the cycle writes the row without a model", () => {
  it("stores only gaps and unanswered facts and spends nothing", async () => {
    const person = await seedPerson();
    await seedJob();

    const result = await runCandidateAgentPersonCycle(t.db, { personId: person.id }, deps);

    expect(result.assess.assessed).toBe(1);
    const [row] = await assessmentRows();
    expect(row?.payload).toEqual({
      gaps: [],
      unanswered: [],
    });
    const stored = await t.db.execute(
      sql`SELECT to_jsonb(a) AS body FROM candidate_job_assessments a`,
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.body).not.toHaveProperty("model_id");
    expect(await t.db.select().from(llmSpendLedger)).toEqual([]);
  });
});
