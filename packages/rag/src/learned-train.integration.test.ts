import {
  impressions,
  jobs,
  matchOutcomes,
  organizations,
  persons,
  recordInterest,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { matchJobsForPerson, matchPersonsForJob } from "./match";
import { MATCH_PROPENSITY_V1 } from "./learned";
import { buildTrainingDataset, readCaptureWindow, trainLearnedArtifact } from "./learned-train";
import { reindexJob, reindexPerson } from "./reindex";
import { precomputeAllForTest } from "./testing/precompute-all";

/**
 * The offline trainer against a real database: capture is seeded through the
 * REAL engine (impressions carry genuine v2 explanations) and the REAL
 * interest choke point; the trainer must label the attributable pair,
 * produce a byte-stable artifact under an injected `trainedAt`, and never
 * write the database (SELECT-only, asserted by a statement spy).
 */

function resume(): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Aiko Tanaka", label: "Backend Developer", summary: "Builds services." },
    skills: [{ name: "React/Next.js, TypeScript" }],
    // Matching requires at least one work or education entry.
    work: [{ name: "Acme", position: "Engineer" }],
    // The location satisfies eligibility without changing the indexed text.
    desiredLocations: ["JP"],
    mobility: "open_to_move",
    openToWork: true,
  });
}

function matchedPosting(): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Frontend Craftsperson",
    description: "Builds services.",
    hiringOrganization: { name: "matchwire" },
    skills: ["React/Next.js, TypeScript"],
  });
}

function distantPosting(): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Mainframe Operator",
    description: "Maintain the nightly batch window.",
    hiringOrganization: { name: "legacyco" },
    skills: ["COBOL"],
  });
}

function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(1536).fill(0);
  vector[hash % 1536] = 1;
  return vector;
}
const fakeEmbed = async (texts: string[]): Promise<number[][]> => texts.map(embeddingFor);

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

describe("match:train (offline IPS/SNIPS trainer)", () => {
  it("labels engine-logged exposure through the real signals, trains byte-stable, and never writes", async () => {
    // Seed through the REAL pipeline: two shown jobs, engine-logged.
    const person = first(
      await t.db.insert(persons).values({ name: "Aiko", resume: resume() }).returning(),
    );
    await reindexPerson(t.db, { personId: person.id }, { embed: fakeEmbed });
    const seedJob = async (doc: JobPosting) => {
      const job = first(
        await t.db
          .insert(jobs)
          .values({ organizationId, title: doc.title, posting: doc, publishedAt: new Date() })
          .returning(),
      );
      await reindexJob(t.db, { organizationId, jobId: job.id }, { embed: fakeEmbed });
      return job;
    };
    const near = await seedJob(matchedPosting());
    await seedJob(distantPosting());
    await precomputeAllForTest(t.db);
    // Shown two days ago: the interest recorded NOW lands inside the window.
    const shownAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const proposals = await matchJobsForPerson(
      t.db,
      null,
      { personId: person.id, viewerToken: person.subjectToken },
      { now: () => shownAt },
    );
    expect(proposals).toHaveLength(2);

    // The candidate acts on the near job only, so one of the two exposures is positive.
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        personToken: person.subjectToken,
        jobId: near.id,
        kind: "interested",
      },
    );

    // The trainer reads through a statement spy: SELECT-only, zero writes.
    const statements: string[] = [];
    const spyDb = drizzle(t.pool, {
      logger: {
        logQuery(query) {
          statements.push(query);
        },
      },
    });
    const window = {
      from: new Date(shownAt.getTime() - 24 * 60 * 60 * 1000),
      to: new Date(Date.now() + 60 * 1000),
    };
    const { exposures, signals } = await readCaptureWindow(spyDb, window, 14);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement).toMatch(/^select/i);
    }

    const dataset = buildTrainingDataset(exposures, signals, 14);
    expect(dataset.skipped).toBe(0);
    expect(dataset.groups).toBe(1);
    expect(dataset.events).toHaveLength(2);
    const positives = dataset.events.filter((event) => event.label === 1);
    expect(positives).toHaveLength(1); // the interested pair, nothing else

    const options = {
      estimator: "snips" as const,
      artifactId: "w-test",
      trainedAt: new Date("2026-07-27T00:00:00.000Z"),
      trainingWindow: window,
    };
    const firstArtifact = trainLearnedArtifact(dataset, options);
    const reread = await readCaptureWindow(spyDb, window, 14);
    const secondArtifact = trainLearnedArtifact(
      buildTrainingDataset(reread.exposures, reread.signals, 14),
      options,
    );
    // Byte-stable: same capture, same options → identical JSON.
    expect(JSON.stringify(secondArtifact)).toBe(JSON.stringify(firstArtifact));
    expect(firstArtifact.propensity).toBe(MATCH_PROPENSITY_V1);
    expect(firstArtifact.holdout.estimator).toBe("snips");
  });

  it("a job owned by another organization than the reader's session still labels", async () => {
    // Both sides must use the posting's owner. A session organization would turn a positive
    // example into a negative one.
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const person = first(
      await t.db.insert(persons).values({ name: "Aiko", resume: resume() }).returning(),
    );
    await reindexPerson(t.db, { personId: person.id }, { embed: fakeEmbed });
    // The ONLY published job in the market belongs to organization B, while
    // the reader's session is anchored to organization A.
    const foreign = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: otherOrganizationId,
          title: matchedPosting().title,
          posting: matchedPosting(),
          publishedAt: new Date(),
        })
        .returning(),
    );
    await reindexJob(
      t.db,
      { organizationId: otherOrganizationId, jobId: foreign.id },
      { embed: fakeEmbed },
    );
    await precomputeAllForTest(t.db);

    const shownAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const proposals = await matchJobsForPerson(
      t.db,
      null,
      { personId: person.id, viewerToken: person.subjectToken },
      { now: () => shownAt },
    );
    expect(proposals.map((proposal) => proposal.itemRef)).toEqual([foreign.id]);
    const [exposure] = await t.db.select().from(impressions);
    expect(exposure?.organizationId).toBe(otherOrganizationId);

    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        personToken: person.subjectToken,
        jobId: foreign.id,
        kind: "interested",
      },
    );

    const window = {
      from: new Date(shownAt.getTime() - 24 * 60 * 60 * 1000),
      to: new Date(Date.now() + 60 * 1000),
    };
    const { exposures, signals } = await readCaptureWindow(t.db, window, 14);
    const dataset = buildTrainingDataset(exposures, signals, 14);
    expect(dataset.skipped).toBe(0);
    expect(dataset.events).toHaveLength(1);
    expect(dataset.events[0]?.label).toBe(1);
  });

  it("weak verbs and out-of-window signals never label (end-to-end join)", async () => {
    const person = first(
      await t.db.insert(persons).values({ name: "Aiko", resume: resume() }).returning(),
    );
    await reindexPerson(t.db, { personId: person.id }, { embed: fakeEmbed });
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: matchedPosting().title,
          posting: matchedPosting(),
          publishedAt: new Date(),
        })
        .returning(),
    );
    await reindexJob(t.db, { organizationId, jobId: job.id }, { embed: fakeEmbed });
    await precomputeAllForTest(t.db);
    // Shown 20 days ago: today's signals are OUTSIDE the 14-day window.
    const shownAt = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    await matchJobsForPerson(
      t.db,
      null,
      { personId: person.id, viewerToken: person.subjectToken },
      { now: () => shownAt },
    );
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        personToken: person.subjectToken,
        jobId: job.id,
        kind: "saved", // weak verb — and outside the window anyway
      },
    );

    const window = {
      from: new Date(shownAt.getTime() - 24 * 60 * 60 * 1000),
      to: new Date(),
    };
    const { exposures, signals } = await readCaptureWindow(t.db, window, 14);
    const dataset = buildTrainingDataset(exposures, signals, 14);
    expect(dataset.events).toHaveLength(1);
    expect(dataset.events[0]?.label).toBe(0);
  });

  it("person impressions label from the staff viewer's own interested only — the shown person's outcome elsewhere never labels", async () => {
    // A staff viewer browses a job's person list: engine-logged person-kind
    // exposure (itemRef = the shown person's subject token).
    const shown = first(
      await t.db.insert(persons).values({ name: "Aiko", resume: resume() }).returning(),
    );
    await reindexPerson(t.db, { personId: shown.id }, { embed: fakeEmbed });
    const browsed = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: matchedPosting().title,
          posting: matchedPosting(),
          publishedAt: new Date(),
        })
        .returning(),
    );
    await reindexJob(t.db, { organizationId, jobId: browsed.id }, { embed: fakeEmbed });
    await precomputeAllForTest(t.db);
    const staffViewer = "77777777-7777-4777-8777-777777777777";
    const shownAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: browsed.id, viewerToken: staffViewer },
      { now: () => shownAt },
    );
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.itemRef).toBe(shown.subjectToken);

    // The shown person reaches a positive outcome on ANOTHER job in the same
    // organization — in-window, but with no impression-joinable pair.
    const otherJob = first(
      await t.db
        .insert(jobs)
        .values({ organizationId, title: distantPosting().title, posting: distantPosting() })
        .returning(),
    );
    await t.db.insert(matchOutcomes).values({
      organizationId,
      provenance: "provided",
      occurredAt: new Date(),
      personToken: shown.subjectToken,
      jobId: otherJob.id,
      kind: "hired",
    });

    const window = {
      from: new Date(shownAt.getTime() - 24 * 60 * 60 * 1000),
      to: new Date(Date.now() + 60 * 1000),
    };
    const before = await readCaptureWindow(t.db, window, 14);
    const beforeDataset = buildTrainingDataset(before.exposures, before.signals, 14);
    expect(beforeDataset.skipped).toBe(0);
    expect(beforeDataset.events).toHaveLength(1);
    expect(beforeDataset.events[0]?.label).toBe(0);

    // The staff viewer acts on the shown person through the real choke
    // point: the pair-honest positive that labels this exposure.
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: staffViewer,
        direction: "job_to_person",
        personToken: shown.subjectToken,
        jobId: browsed.id,
        kind: "offered",
      },
    );
    const after = await readCaptureWindow(t.db, window, 14);
    const afterDataset = buildTrainingDataset(after.exposures, after.signals, 14);
    expect(afterDataset.events).toHaveLength(1);
    expect(afterDataset.events[0]?.label).toBe(1);
  });
});
