import { impressions, jobs, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { matchDegradation } from "./degradation";
import { matchJobsForPerson, matchPersonsForJob } from "./match";
import { reindexJob, reindexPerson } from "./reindex";
import { precomputeAllForTest } from "./testing/precompute-all";

/**
 * Exercises the empty-result degradation probe against a real database with
 * a fake embedding seam. The tests cover the corpus signal, source signal,
 * genuine no-match, the disclosure
 * (no-oracle) invariant, and engine invariance on the degraded-empty path.
 */

const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function resume(): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Aiko Tanaka", summary: "Builds resilient services." },
    skills: [{ name: "TypeScript" }],
    // Matching requires at least one work or education entry.
    work: [{ name: "Acme", position: "Engineer" }],
  });
}

function posting(): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Platform Engineer",
    description: "Builds resilient services.",
    hiringOrganization: { name: "matchwire" },
    skills: ["TypeScript"],
  });
}

/** Deterministic unit vector on a text-derived axis (identical text → aligned). */
function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(1536).fill(0);
  vector[hash % 1536] = 1;
  return vector;
}

const fakeEmbedder = {
  embed: async (texts: string[]): Promise<number[][]> => texts.map(embeddingFor),
};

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
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});

/** `index: false` = the pending state (row exists, ZERO chunks). */
async function seedPerson(options: { index?: boolean } = {}) {
  const doc = resume();
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "", resume: doc })
      .returning(),
  );
  if (options.index ?? true) {
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder);
  }
  return person;
}

/** Published by default; `index: false` = published but not yet indexed. */
async function seedJob(
  options: { organization?: string; index?: boolean; published?: boolean } = {},
) {
  const organization = options.organization ?? organizationId;
  const doc = posting();
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organization,
        title: doc.title,
        posting: doc,
        publishedAt: (options.published ?? true) ? new Date() : null,
      })
      .returning(),
  );
  if (options.index ?? true) {
    await reindexJob(t.db, { organizationId: organization, jobId: job.id }, fakeEmbedder);
  }
  return job;
}

/** Warm every seeded owner's stored ranking (the serve reads `match_rankings`, ADR-0072). */
async function warm() {
  await precomputeAllForTest(t.db);
}

describe("matchDegradation — person → jobs direction", () => {
  it("corpus signal: a published job with zero chunks yields index_pending", async () => {
    const person = await seedPerson();
    await seedJob({ index: false });
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toEqual({
      reason: "index_pending",
    });
  });

  it("source signal: the viewer's own chunk-less profile yields index_pending even with an indexed counterpart corpus", async () => {
    const person = await seedPerson({ index: false });
    await seedJob();
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toEqual({
      reason: "index_pending",
    });
  });

  it("genuine no-match: both sides indexed and the ranking stored yields undefined — never an error", async () => {
    const person = await seedPerson();
    await seedJob();
    await warm();
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toBeUndefined();
  });

  it("precompute signal: both sides indexed but the person's stored ranking absent yields precompute_pending; warming clears it", async () => {
    const person = await seedPerson();
    await seedJob();
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toEqual({
      reason: "precompute_pending",
    });
    await warm();
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toBeUndefined();
  });

  it("precompute signal ranks AFTER the index signals: an unindexed source reports index_pending even with no stored ranking", async () => {
    const person = await seedPerson({ index: false });
    await seedJob();
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toEqual({
      reason: "index_pending",
    });
  });

  it("nothing to show: an indexed person with ZERO published jobs yields undefined", async () => {
    const person = await seedPerson();
    await seedJob({ published: false });
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toBeUndefined();
  });

  it("the corpus is the whole market: another employer's published-but-unindexed posting reports index_pending though the anchor organization holds none", async () => {
    // The person's market is every employer's published postings, so the corpus
    // signal must see this posting. A probe narrowed to the anchor
    // organization would report a genuine no-match while the index is still building.
    const person = await seedPerson();
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    await seedJob({ organization: otherOrg, index: false });
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toEqual({
      reason: "index_pending",
    });
  });

  it("another employer's indexed posting counts as ready because both readers use the same market", async () => {
    const person = await seedPerson();
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    await seedJob({ organization: otherOrg });
    await warm();
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toBeUndefined();
  });

  it("another employer's UNPUBLISHED posting is not a corpus: published_at stays the only visibility fact", async () => {
    const person = await seedPerson();
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    await seedJob({ organization: otherOrg, published: false, index: false });
    await expect(matchDegradation(t.db, { personId: person.id })).resolves.toBeUndefined();
  });
});

describe("matchDegradation — job → persons direction", () => {
  it("corpus signal: persons exist with zero resume chunks yields index_pending", async () => {
    const job = await seedJob();
    await seedPerson({ index: false });
    await expect(matchDegradation(t.db, { organizationId, jobId: job.id })).resolves.toEqual({
      reason: "index_pending",
    });
  });

  it("source signal: the organization's own chunk-less job yields index_pending even with an indexed candidate corpus", async () => {
    const job = await seedJob({ index: false });
    await seedPerson();
    await expect(matchDegradation(t.db, { organizationId, jobId: job.id })).resolves.toEqual({
      reason: "index_pending",
    });
  });

  it("genuine no-match: both sides indexed and the ranking stored yields undefined", async () => {
    const job = await seedJob();
    await seedPerson();
    await warm();
    await expect(
      matchDegradation(t.db, { organizationId, jobId: job.id }),
    ).resolves.toBeUndefined();
  });

  it("precompute signal: both sides indexed but the job's stored ranking absent yields precompute_pending; warming clears it", async () => {
    const job = await seedJob();
    await seedPerson();
    await expect(matchDegradation(t.db, { organizationId, jobId: job.id })).resolves.toEqual({
      reason: "precompute_pending",
    });
    await warm();
    await expect(
      matchDegradation(t.db, { organizationId, jobId: job.id }),
    ).resolves.toBeUndefined();
  });

  it("the precompute signal is gated by the SOURCE's visibility: another organization's job id reports only what the corpus says", async () => {
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreign = await seedJob({ organization: otherOrg });
    await seedPerson();
    // Indexed corpus, no stored ranking anywhere — yet the anchor
    // organization cannot see this job, so nothing about it is reported.
    await expect(
      matchDegradation(t.db, { organizationId, jobId: foreign.id }),
    ).resolves.toBeUndefined();
  });
});

describe("disclosure invariant — no existence oracle", () => {
  it("unknown personIds probe identically to an indexed person's call: corpus signal only", async () => {
    // Indexed + warmed corpus: a visible indexed person and an unknown id
    // yield the same undefined — an unknown id skips the source signals
    // rather than revealing anything.
    await seedJob();
    const visible = await seedPerson();
    await warm();
    for (const personId of [visible.id, crypto.randomUUID()]) {
      await expect(matchDegradation(t.db, { personId })).resolves.toBeUndefined();
    }
  });

  it("an unknown personId skips the precompute signal too: no stored ranking for anyone, still no oracle", async () => {
    await seedJob();
    const visible = await seedPerson();
    // The visible person has chunks and no stored ranking — precompute
    // pending for THEM; an unknown id must not be told the same thing, because
    // the answer would reveal that the id names nobody.
    await expect(matchDegradation(t.db, { personId: visible.id })).resolves.toEqual({
      reason: "precompute_pending",
    });
    await expect(
      matchDegradation(t.db, { personId: crypto.randomUUID() }),
    ).resolves.toBeUndefined();
  });

  it("with a pending corpus the source-independent corpus signal answers unknown and real ids identically", async () => {
    await seedJob({ index: false });
    const visible = await seedPerson();
    for (const personId of [visible.id, crypto.randomUUID()]) {
      await expect(matchDegradation(t.db, { personId })).resolves.toEqual({
        reason: "index_pending",
      });
    }
  });
});

describe("engine invariance", () => {
  it("the degraded-empty path still returns [] from both engines and writes ZERO impressions (exposure-or-fail untouched)", async () => {
    const person = await seedPerson({ index: false });
    const job = await seedJob({ index: false });
    await expect(
      matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER }),
    ).resolves.toEqual([]);
    await expect(
      matchPersonsForJob(t.db, { organizationId }, { jobId: job.id, viewerToken: VIEWER }),
    ).resolves.toEqual([]);
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });
});
