import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { impressions, jobs, organizations, persons, recordInterest } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { asc } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LEARNED_ARTIFACT_ENV, LearnedArtifactError, resetLearnedArtifactCache } from "./learned";
import { MATCH_RANKER_VERSION, matchJobsForPerson } from "./match";
import { reindexJob, reindexPerson } from "./reindex";
import { precomputeAllForTest } from "./testing/precompute-all";
import { artifactFixture } from "./testing/learned-fixtures";

/**
 * The learned rerank stage against a real database: a deterministic reorder
 * under an injected artifact file, a loud typed failure on a malformed
 * artifact, and — the ADR-0129 disclosure lock — serving output independent
 * of counterpart-side signal writes.
 */

const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const STAFF = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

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
let dir: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mw-learned-int-"));
  resetLearnedArtifactCache();
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});
afterEach(() => {
  delete process.env[LEARNED_ARTIFACT_ENV];
  resetLearnedArtifactCache();
  rmSync(dir, { recursive: true, force: true });
});

async function seedCorpus() {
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
  const far = await seedJob(distantPosting());
  // The serve reads the STORED ranking (ADR-0072): warm it before any call.
  await precomputeAllForTest(t.db);
  return { person, near, far };
}

function useArtifact(json: unknown): string {
  const path = join(dir, "artifact.json");
  const artifactFileContents = typeof json === "string" ? json : JSON.stringify(json);
  writeFileSync(path, artifactFileContents);
  process.env[LEARNED_ARTIFACT_ENV] = path;
  resetLearnedArtifactCache();
  return path;
}

describe("learned stage", () => {
  it("with an artifact: deterministic reorder per weights, +learned:<artifactId> stamped, scores stay the combined scores", async () => {
    const { person, near, far } = await seedCorpus();
    const input = { personId: person.id, viewerToken: VIEWER };
    const baseline = await matchJobsForPerson(t.db, null, input);
    expect(baseline.map((proposal) => proposal.itemRef)).toEqual([near.id, far.id]);
    const scoreByRef = new Map(baseline.map((proposal) => [proposal.itemRef, proposal.score]));

    // A negative weight on the combined score inverts the order — the
    // reorder is a pure function of the artifact weights.
    useArtifact(
      artifactFixture({
        artifactId: "w-inverted",
        weights: {
          forward: 0,
          reverse: 0,
          combined: -1,
          forwardRank: 0,
          rankingCount: 0,
          retrieverCount: 0,
          topSectionWeight: 0,
        },
      }),
    );
    const reranked = await matchJobsForPerson(t.db, null, input);
    expect(reranked.map((proposal) => proposal.itemRef)).toEqual([far.id, near.id]);
    for (const proposal of reranked) {
      // The learned stage REORDERS; the displayed score stays the combined score.
      expect(proposal.score).toBe(scoreByRef.get(proposal.itemRef));
      expect(proposal.explanation?.stages).toEqual(["learned:w-inverted"]);
      expect(proposal.explanation?.reciprocal?.combined).toBe(proposal.score);
    }
    const rows = await t.db.select().from(impressions).orderBy(asc(impressions.occurredAt));
    const stamped = new Set(rows.map((row) => row.rankerVersion));
    expect(stamped.has(`${MATCH_RANKER_VERSION}+learned:w-inverted`)).toBe(true);
  });

  it("a malformed artifact fails the match call loudly with the typed error and logs nothing", async () => {
    const { person } = await seedCorpus();
    useArtifact("{not json");
    await expect(
      matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER }),
    ).rejects.toBeInstanceOf(LearnedArtifactError);
    useArtifact({ artifactId: "w1", featureRegistry: "v2" });
    await expect(
      matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER }),
    ).rejects.toBeInstanceOf(LearnedArtifactError);
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });

  it("no signal reads at serving time: counterpart-side negatives change NOTHING in the served output", async () => {
    const { person, near } = await seedCorpus();
    useArtifact(artifactFixture({ artifactId: "w-live" }));
    const input = { personId: person.id, viewerToken: VIEWER };
    const before = await matchJobsForPerson(t.db, null, input);

    // The org side declines the pair — a suppressed negative (ADR-0084)
    // that must never move visible rank or any serving feature.
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: STAFF,
        direction: "job_to_person",
        personToken: person.subjectToken,
        jobId: near.id,
        kind: "declined",
      },
    );

    const after = await matchJobsForPerson(t.db, null, input);
    expect(after).toEqual(before); // proposals, scores, explanations — bit-identical
  });
});
