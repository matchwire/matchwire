import type { CandidateProfile, JobFitReportPayload } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getJobFitReport, upsertJobFitReport } from "./job-fit-reports";
import { jobs, organizations, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage of the `job_fit_reports` choke: upsert → get
 * roundtrip, ONE row per (organization, job, person) pair rebuilt on
 * conflict, cross-organization invisibility, and parse failure = zero writes — including the
 * evidence-seating rule (a `supports` without evidence never reaches the
 * row). Real database per ADR-0056.
 */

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

async function seedJob(owner = organizationId) {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title: "Founding SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding SRE",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
}

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as CandidateProfile,
      })
      .returning(),
  );
}

const payload = (reading: JobFitReportPayload["reading"] = "positive"): JobFitReportPayload => ({
  briefVersion: 1,
  profileVersion: null,
  disclosureLevel: "full",
  judgments: [
    {
      criterionId: "meet-1",
      verdict: "supports",
      evidence: { text: "One sentence of evidence." },
    },
    { criterionId: "decline-1", verdict: "unknown", evidence: null },
  ],
  reading,
});

describe("job-fit-reports choke points", () => {
  it("upsert → get roundtrips the parsed payload for the pair", async () => {
    const job = await seedJob();
    const person = await seedPerson("Taro Verdict");
    await upsertJobFitReport(t.db, context(), {
      jobId: job.id,
      personId: person.id,
      payload: payload(),
      inputDigest: "digest-1",
      modelId: "claude-haiku-test",
    });
    await expect(
      getJobFitReport(t.db, context(), { jobId: job.id, personId: person.id }),
    ).resolves.toMatchObject({ payload: payload(), inputDigest: "digest-1" });
  });

  it("rebuilding the pair updates the ONE row (pair unique, onConflictDoUpdate)", async () => {
    const job = await seedJob();
    const person = await seedPerson("Taro Verdict");
    await upsertJobFitReport(t.db, context(), {
      jobId: job.id,
      personId: person.id,
      payload: payload("positive"),
      inputDigest: "digest-a",
      modelId: "m",
    });
    await upsertJobFitReport(t.db, context(), {
      jobId: job.id,
      personId: person.id,
      payload: payload("even"),
      inputDigest: "digest-b",
      modelId: "m",
    });
    const row = await getJobFitReport(t.db, context(), { jobId: job.id, personId: person.id });
    expect(row?.payload.reading).toBe("even");
    expect(row?.inputDigest).toBe("digest-b");
  });

  it("cross-organization reads are null (indistinguishable from never judged)", async () => {
    const job = await seedJob();
    const person = await seedPerson("Taro Verdict");
    await upsertJobFitReport(t.db, context(), {
      jobId: job.id,
      personId: person.id,
      payload: payload(),
      inputDigest: "d",
      modelId: "m",
    });
    await expect(
      getJobFitReport(t.db, otherContext(), { jobId: job.id, personId: person.id }),
    ).resolves.toBeNull();
  });

  it("parse failure = zero writes: a supports without evidence never reaches the row", async () => {
    const job = await seedJob();
    const person = await seedPerson("Taro Verdict");
    const unseated = {
      ...payload(),
      judgments: [{ criterionId: "meet-1", verdict: "supports", evidence: null }],
    };
    await expect(
      upsertJobFitReport(t.db, context(), {
        jobId: job.id,
        personId: person.id,
        payload: unseated as unknown as JobFitReportPayload,
        inputDigest: "d",
        modelId: "m",
      }),
    ).rejects.toThrow();
    await expect(
      getJobFitReport(t.db, context(), { jobId: job.id, personId: person.id }),
    ).resolves.toBeNull();
  });

  it("erasing the person cascades the report away (FK)", async () => {
    const job = await seedJob();
    const person = await seedPerson("Taro Verdict");
    await upsertJobFitReport(t.db, context(), {
      jobId: job.id,
      personId: person.id,
      payload: payload(),
      inputDigest: "d",
      modelId: "m",
    });
    await t.db.delete(persons);
    await expect(
      getJobFitReport(t.db, context(), { jobId: job.id, personId: person.id }),
    ).resolves.toBeNull();
  });
});
