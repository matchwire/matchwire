import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { asc } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FAIRNESS_POLICY_ENV, FairnessPolicyError, resetFairnessPolicyCache } from "./fairness";
import { auditSegments, foldServedLists, readAuditWindow } from "./fairness-audit";
import { MATCH_RANKER_VERSION, matchJobsForPerson } from "./match";
import { reindexJob, reindexPerson } from "./reindex";
import { precomputeAllForTest } from "./testing/precompute-all";

/**
 * The fairness rerank stage and the audit against a real database: an
 * injected policy reorders the returned set, stamps `+fair:<policyId>`, and
 * leaves capture label-free (no bucket vocabulary anywhere in the written
 * rows); the audit reads the same log SELECT-only and reports aggregates
 * only.
 */

const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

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
  dir = mkdtempSync(join(tmpdir(), "mw-fairness-int-"));
  resetFairnessPolicyCache();
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});
afterEach(() => {
  delete process.env[FAIRNESS_POLICY_ENV];
  resetFairnessPolicyCache();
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

function usePolicy(json: unknown): void {
  const path = join(dir, "policy.json");
  const policyFileContents = typeof json === "string" ? json : JSON.stringify(json);
  writeFileSync(path, policyFileContents);
  process.env[FAIRNESS_POLICY_ENV] = path;
  resetFairnessPolicyCache();
}

describe("fairness stage (ADR-0107)", () => {
  it("with a policy: DetConstSort reorder applied, +fair:<policyId> stamped, NO bucket label in any written row", async () => {
    const { person, near, far } = await seedCorpus();
    // A target of 0.5 for each job's bucket keeps score order: no floor binds
    // at slot 1. So the far job's bucket gets the target 1: slot 1 demands it,
    // and the near job (unmapped) fills behind it.
    usePolicy({
      policyId: "audit-demo.1",
      buckets: { [far.id]: "focus" },
      targets: { focus: 1 },
      k: 2,
    });
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    expect(proposals.map((proposal) => proposal.itemRef)).toEqual([far.id, near.id]);
    for (const proposal of proposals) {
      expect(proposal.explanation?.stages).toEqual(["fair:audit-demo.1"]);
    }
    const rows = await t.db.select().from(impressions).orderBy(asc(impressions.rank));
    expect(rows.map((row) => row.itemRef)).toEqual([far.id, near.id]);
    for (const [index, row] of rows.entries()) {
      expect(row.rankerVersion).toBe(`${MATCH_RANKER_VERSION}+fair:audit-demo.1`);
      expect(row.rank).toBe(index);
      // The group label never enters public capture — only the policyId is
      // observable, via the ranker version (ADR-0107 / spec R5).
      const serialized = JSON.stringify(row.context);
      expect(serialized).not.toContain("focus");
      expect(serialized).not.toContain("bucket");
    }
  });

  it("a malformed policy fails the match call loudly with the typed error and logs nothing", async () => {
    const { person } = await seedCorpus();
    usePolicy("{broken");
    await expect(
      matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER }),
    ).rejects.toBeInstanceOf(FairnessPolicyError);
    usePolicy({ policyId: "ok", buckets: {}, targets: { g: 2 }, k: 1 });
    await expect(
      matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER }),
    ).rejects.toBeInstanceOf(FairnessPolicyError);
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });
});

describe("match:fairness-audit (SELECT-only, aggregate-only)", () => {
  it("folds the engine's own log into segments with concentration and Skew/NDKL, writing nothing", async () => {
    const { person, near, far } = await seedCorpus();
    await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
      surface: "web:fixture-rail",
    });

    const statements: string[] = [];
    const spyDb = drizzle(t.pool, {
      logger: {
        logQuery(query) {
          statements.push(query);
        },
      },
    });
    const window = {
      from: new Date(Date.now() - 60_000),
      to: new Date(Date.now() + 60_000),
    };
    const rows = await readAuditWindow(spyDb, window);
    expect(rows).toHaveLength(2);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement).toMatch(/^select/i);
    }

    const segments = auditSegments(foldServedLists(rows), {
      buckets: new Map([
        [near.id, "g1"],
        [far.id, "g2"],
      ]),
      targets: new Map([
        ["g1", 0.5],
        ["g2", 0.5],
      ]),
      k: 1,
    });
    expect(segments).toHaveLength(1);
    const segment = segments[0];
    expect(segment).toBeDefined();
    if (segment === undefined) return;
    expect(segment.rankerVersion).toBe(MATCH_RANKER_VERSION);
    expect(segment.surface).toBe("web:fixture-rail");
    expect(segment.lists).toBe(1);
    expect(segment.impressions).toBe(2);
    // Hand-derived (two ranks): topShare = 1/(1 + 1/log2 3).
    expect(segment.exposure.topShare).toBeCloseTo(1 / (1 + 1 / Math.log2(3)), 12);
    // near ranked first → g1 over-exposed at k=1 by ln 2; g2 absent → null.
    expect(segment.fairness?.skewAtK).toEqual({ g1: Math.log(2), g2: null });
    // Aggregate-only output: no viewer token in the serialized report.
    expect(JSON.stringify(segments)).not.toContain(VIEWER);
  });
});
