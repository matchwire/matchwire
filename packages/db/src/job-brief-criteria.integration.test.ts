import type { JobBriefCriteriaPayload } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getJobBriefCriteria, upsertJobBriefCriteria } from "./job-brief-criteria";
import { jobs, organizations } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage of the `job_brief_criteria` choke pair: upsert →
 * get roundtrip, one row per (job, brief version) with old versions
 * retained, rebuild on the same version, cross-organization invisibility,
 * and parse failure = zero writes. Real database per ADR-0056.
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

const payload = (text: string): JobBriefCriteriaPayload => ({
  criteria: [
    { id: "meet-1", kind: "meet", text },
    { id: "decline-1", kind: "decline", text: "Decline candidates seeking management only" },
  ],
});

describe("job-brief-criteria choke points", () => {
  it("upsert → get roundtrips the parsed payload per (job, brief version)", async () => {
    const job = await seedJob();
    const stored = await upsertJobBriefCriteria(t.db, context(), {
      jobId: job.id,
      briefVersion: 1,
      payload: payload("Can explain design decisions"),
      inputDigest: "digest-v1",
      modelId: "claude-haiku-test",
    });
    expect(stored.briefVersion).toBe(1);
    await expect(
      getJobBriefCriteria(t.db, context(), { jobId: job.id, briefVersion: 1 }),
    ).resolves.toMatchObject({
      payload: payload("Can explain design decisions"),
      inputDigest: "digest-v1",
    });
  });

  it("old brief versions are retained beside the new one (fit reports resolve their pinned text)", async () => {
    const job = await seedJob();
    await upsertJobBriefCriteria(t.db, context(), {
      jobId: job.id,
      briefVersion: 1,
      payload: payload("Criteria v1"),
      inputDigest: "digest-v1",
      modelId: "m",
    });
    await upsertJobBriefCriteria(t.db, context(), {
      jobId: job.id,
      briefVersion: 2,
      payload: payload("Criteria v2"),
      inputDigest: "digest-v2",
      modelId: "m",
    });
    await expect(
      getJobBriefCriteria(t.db, context(), { jobId: job.id, briefVersion: 1 }),
    ).resolves.toMatchObject({ payload: payload("Criteria v1") });
    await expect(
      getJobBriefCriteria(t.db, context(), { jobId: job.id, briefVersion: 2 }),
    ).resolves.toMatchObject({ payload: payload("Criteria v2") });
  });

  it("re-deriving the same version rebuilds the ONE row (pair unique, onConflictDoUpdate)", async () => {
    const job = await seedJob();
    await upsertJobBriefCriteria(t.db, context(), {
      jobId: job.id,
      briefVersion: 1,
      payload: payload("First"),
      inputDigest: "digest-a",
      modelId: "m",
    });
    await upsertJobBriefCriteria(t.db, context(), {
      jobId: job.id,
      briefVersion: 1,
      payload: payload("Recomputed"),
      inputDigest: "digest-b",
      modelId: "m",
    });
    const row = await getJobBriefCriteria(t.db, context(), { jobId: job.id, briefVersion: 1 });
    expect(row?.payload).toEqual(payload("Recomputed"));
    expect(row?.inputDigest).toBe("digest-b");
  });

  it("cross-organization reads are null and never-derived versions are null (zero oracle)", async () => {
    const job = await seedJob();
    await upsertJobBriefCriteria(t.db, context(), {
      jobId: job.id,
      briefVersion: 1,
      payload: payload("Criteria"),
      inputDigest: "d",
      modelId: "m",
    });
    await expect(
      getJobBriefCriteria(t.db, otherContext(), { jobId: job.id, briefVersion: 1 }),
    ).resolves.toBeNull();
    await expect(
      getJobBriefCriteria(t.db, context(), { jobId: job.id, briefVersion: 2 }),
    ).resolves.toBeNull();
    await expect(
      getJobBriefCriteria(t.db, context(), { jobId: "garbage", briefVersion: 1 }),
    ).resolves.toBeNull();
  });

  it("a cross-organization WRITE refuses and writes nothing — the owner's row survives and stays derivable", async () => {
    const job = await seedJob();
    await upsertJobBriefCriteria(t.db, context(), {
      jobId: job.id,
      briefVersion: 1,
      payload: payload("Owner criteria"),
      inputDigest: "digest-owner",
      modelId: "m",
    });
    // The row UNIQUE is (job_id, brief_version) with no organization axis,
    // so the in-tx ownership gate is what keeps a mis-contexted caller from
    // overwriting the owner's derivation. One indistinguishable refusal for
    // cross-org and nonexistent jobs alike (zero oracle).
    await expect(
      upsertJobBriefCriteria(t.db, otherContext(), {
        jobId: job.id,
        briefVersion: 1,
        payload: payload("External override"),
        inputDigest: "digest-foreign",
        modelId: "m",
      }),
    ).rejects.toThrow("no such job in this organization");
    await expect(
      upsertJobBriefCriteria(t.db, otherContext(), {
        jobId: "1b1f4f2e-0000-0000-0000-000000000000",
        briefVersion: 1,
        payload: payload("Nonexistent job ID"),
        inputDigest: "digest-foreign",
        modelId: "m",
      }),
    ).rejects.toThrow("no such job in this organization");
    await expect(
      getJobBriefCriteria(t.db, context(), { jobId: job.id, briefVersion: 1 }),
    ).resolves.toMatchObject({ payload: payload("Owner criteria"), inputDigest: "digest-owner" });
    // The owner keeps deriving on the same version unimpeded.
    await upsertJobBriefCriteria(t.db, context(), {
      jobId: job.id,
      briefVersion: 1,
      payload: payload("Recomputed by owner"),
      inputDigest: "digest-owner-2",
      modelId: "m",
    });
    await expect(
      getJobBriefCriteria(t.db, context(), { jobId: job.id, briefVersion: 1 }),
    ).resolves.toMatchObject({ inputDigest: "digest-owner-2" });
  });

  it("parse failure = zero writes (over-cap criteria never reach the row)", async () => {
    const job = await seedJob();
    const nine = Array.from({ length: 9 }, (_, i) => ({
      id: `meet-${i}`,
      kind: "meet" as const,
      text: "Criteria",
    }));
    await expect(
      upsertJobBriefCriteria(t.db, context(), {
        jobId: job.id,
        briefVersion: 1,
        payload: { criteria: nine },
        inputDigest: "d",
        modelId: "m",
      }),
    ).rejects.toThrow();
    await expect(
      getJobBriefCriteria(t.db, context(), { jobId: job.id, briefVersion: 1 }),
    ).resolves.toBeNull();
  });
});
