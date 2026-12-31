import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countMatchExclusions, matchEligibilitySql } from "./match-eligibility";
import { jobBriefCriteria, jobFitReports, jobs, organizations, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

let t: TestDb;
let organizationId: string;

const POSTING: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding SRE",
  description: "Build the marketplace.",
  hiringOrganization: { name: "matchwire" },
  jobLocations: ["JP-13"],
  remote: "hybrid",
  employmentType: "FULL_TIME",
  baseSalary: { currency: "JPY", min: 9_000_000, unit: "YEAR" },
});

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
});

/** Match-ready (a work entry) with registered conditions, so the eligibility gates admit the person. */
function profile(name: string, overrides: Record<string, unknown>): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name },
    work: [{ name: "Previous employer", position: "SRE", startDate: "2020-04" }],
    desiredLocations: ["JP-13"],
    mobility: "open_to_move",
    openToWork: true,
    ...overrides,
  });
}

async function seedPerson(resume: CandidateProfile): Promise<string> {
  const name = resume.basics.name;
  // The factory above always sets it; the contract types it optional. Fail loudly rather than
  // seeding a nameless row that would make an eligibility miss look like a rule.
  if (name === undefined) throw new Error("test profiles carry a name");
  return first(await t.db.insert(persons).values({ name, resume }).returning()).id;
}

async function eligiblePersonIds(jobId: string): Promise<string[]> {
  const rows = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(
      matchEligibilitySql({
        organizationId: sql`${organizationId}`,
        personId: sql`${persons.id}`,
        servedJobId: sql`${jobId}`,
        direction: "job->persons",
      }),
    );
  return rows.map((row) => row.id).sort();
}

describe("a stored fit report moves nothing on the matching path", () => {
  it("eligibility set and exclusion counts are identical with and without the report", async () => {
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: POSTING.title,
          posting: POSTING,
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    const fits = profile("Taro Fits", {
      desiredSalaries: [{ currency: "JPY", min: 8_000_000, max: 10_000_000 }],
      desiredOfficeFrequency: { min: "office_1_2_days", max: "office_3_4_days" },
    });
    const outside = profile("Hana OutsideFrame", {
      desiredSalaries: [{ currency: "JPY", min: 15_000_000 }],
      desiredEmploymentTypes: ["CONTRACTOR"],
    });
    const fitsId = await seedPerson(fits);
    const outsideId = await seedPerson(outside);
    const silent = await seedPerson(
      candidateProfileSchema.parse({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Jiro Silent" },
      }),
    );

    // The summary lane, present: criteria derived from the brief and a report reading `weak`
    // for the person the conditions also read as outside — the tempting pair.
    await t.db.insert(jobBriefCriteria).values({
      organizationId,
      jobId,
      briefVersion: 1,
      payload: { criteria: [{ id: "c1", text: "Can explain design decisions" }] },
      inputDigest: "a".repeat(64),
      modelId: "test-model",
    });
    await t.db.insert(jobFitReports).values({
      organizationId,
      jobId,
      personId: outsideId,
      payload: {
        briefVersion: 1,
        profileVersion: null,
        disclosureLevel: "full",
        judgments: [
          {
            criterionId: "c1",
            verdict: "against",
            evidence: { text: "No explanation" },
          },
        ],
        reading: "weak",
      },
      inputDigest: "b".repeat(64),
      modelId: "test-model",
      generatedAt: new Date(),
    });

    const measure = async () => ({
      eligible: await eligiblePersonIds(jobId),
      exclusions: await countMatchExclusions(
        t.db,
        { organizationId },
        { personId: null },
        { jobId },
      ),
    });

    const withReport = await measure();
    expect(withReport.eligible).toEqual([fitsId, outsideId].sort());
    expect(withReport.eligible).not.toContain(silent);
    expect(withReport.exclusions.no_profile_material).toBe(1);

    await t.db.delete(jobFitReports);
    await t.db.delete(jobBriefCriteria);
    expect(await t.db.select().from(jobFitReports)).toEqual([]);

    const withoutReport = await measure();
    expect(withoutReport).toEqual(withReport);
  });
});
