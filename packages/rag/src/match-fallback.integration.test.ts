import {
  grantConsent,
  impressions,
  jobs,
  organizations,
  persons,
  withTransaction,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  matchExplanationSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { asc, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hasBm25Capability, resetBm25CapabilityCache } from "./bm25-capability";
import { MATCH_RANKER_VERSION_DENSE, matchJobsForPerson, matchPersonsForJob } from "./match";
import { reindexJob, reindexPerson } from "./reindex";
import { precomputeAllForTest } from "./testing/precompute-all";

/**
 * Exercises ADR-0103's capability-gated vector-only mode against a real
 * database WITHOUT the BM25 capability — a clone of the harness template
 * with `chunks_bm25_idx` and the `pg_search` extension dropped, i.e. exactly
 * what a plain-pgvector deploy (Railway per ADR-0088, Neon per ADR-0029)
 * looks like. The PRECOMPUTE probes the capability and stores dense-only
 * rows; the serve reads those rows, probes nothing, and stamps the dense id
 * their `retrievers` name. The hybrid mode's behavior is covered by
 * `match.integration.test.ts` on the default (capability-present) harness DB.
 */

const SKILL_VERBATIM = "React/Next.js, TypeScript";
const SUMMARY_VERBATIM = "Builds resilient services.";
const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function resume(): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Aiko Tanaka", label: "Backend Developer", summary: SUMMARY_VERBATIM },
    work: [{ name: "Acme", position: "Developer", summary: "Owned the billing pipeline." }],
    skills: [{ name: SKILL_VERBATIM }],
    // The location satisfies eligibility without changing the indexed text.
    desiredLocations: ["JP"],
    mobility: "open_to_move",
    openToWork: true,
  });
}

/** Shares the person's skills and summary text verbatim (dense evidence). */
function matchedPosting(): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Frontend Craftsperson",
    description: SUMMARY_VERBATIM,
    hiringOrganization: { name: "matchwire" },
    skills: [SKILL_VERBATIM],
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

const fakeEmbed = async (texts: string[]): Promise<number[][]> => texts.map(embeddingFor);

let t: TestDb;
let organizationId: string;
/** Every SQL statement the engine sends through the spied client. */
let statements: string[];
/** The spied client the match calls run through (same pool as `t.db`). */
let spyDb: ReturnType<typeof drizzle>;

beforeAll(async () => {
  t = await createTestDb();
  // The capability-absent database: what every deployed environment runs
  // today. Index first (it depends on the extension), then the extension.
  await t.db.execute(sql`DROP INDEX chunks_bm25_idx`);
  await t.db.execute(sql`DROP EXTENSION pg_search`);
  spyDb = drizzle(t.pool, {
    logger: {
      logQuery(query) {
        statements.push(query);
      },
    },
  });
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  // The memo is per process with restart-only production invalidation;
  // tests reset it to stay independent of each other's probes.
  resetBm25CapabilityCache();
  statements = [];
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});

async function seedPerson(doc: CandidateProfile) {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "", resume: doc })
      .returning(),
  );
  await reindexPerson(t.db, { personId: person.id }, { embed: fakeEmbed });
  // The suite asserts dense-only mechanics, not the disclosure fold
  // (ADR-0200): open the person so the full document rides the proposal.
  await grantConsent(t.db, {
    personId: person.id,
    actorPersonId: person.id,
    granteeOrganizationId: organizationId,
    level: "full",
  });
  return person;
}

async function seedJob(doc: JobPosting) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
        title: doc.title,
        posting: doc,
        publishedAt: new Date(),
      })
      .returning(),
  );
  await reindexJob(t.db, { organizationId, jobId: job.id }, { embed: fakeEmbed });
  return job;
}

async function storedImpressions() {
  return await t.db.select().from(impressions).orderBy(asc(impressions.rank));
}

/**
 * Warm every seeded owner's stored ranking (the serve reads `match_rankings`,
 * ADR-0072). The PRECOMPUTE probes the capability through the process memo;
 * it is reset afterwards so every serve below starts un-probed — a serve
 * that probed would then show a `pg_extension` statement on the spy.
 */
async function warm() {
  await precomputeAllForTest(t.db);
  resetBm25CapabilityCache();
}

describe("vector-only mode (capability absent)", () => {
  it("matchJobsForPerson serves the dense-only rows; retrievers ['dense']; dense ranker version :2 logged", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    await warm();

    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    expect(proposals.length).toBeGreaterThan(0);
    expect(proposals[0]?.itemRef).toBe(job.id);
    for (const proposal of proposals) {
      const explanation = proposal.explanation;
      expect(explanation).toBeDefined();
      if (explanation === undefined) continue;
      expect(matchExplanationSchema.parse(explanation)).toEqual(explanation);
      expect(explanation.retrievers).toEqual(["dense"]);
      // The reciprocal default serves dense-only rows too: v2 evidence
      // present (both tables warmed, so the reverse row exists), the
      // proposal score IS the combined score.
      expect(explanation.formatVersion).toBe(2);
      expect(explanation.reciprocal?.windowed).toBe(true);
      expect(explanation.reciprocal?.combined).toBe(proposal.score);
    }
    // One row per RETURNED proposal, scored with the combined score under the
    // dense reciprocal base id — the id the stored rows carry.
    const rows = await storedImpressions();
    expect(rows).toHaveLength(proposals.length);
    rows.forEach((row, index) => {
      expect(row.rankerVersion).toBe(MATCH_RANKER_VERSION_DENSE);
      expect(row.score).toBeCloseTo(proposals[index]?.score ?? Number.NaN, 5);
    });
  });

  it("matchPersonsForJob (the mirror) returns results with the same dense-only facts", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    await warm();

    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );

    expect(proposals.length).toBeGreaterThan(0);
    expect(proposals[0]?.itemRef).toBe(person.subjectToken);
    expect(proposals[0]?.explanation?.retrievers).toEqual(["dense"]);
    const rows = await storedImpressions();
    expect(rows).toHaveLength(proposals.length);
    for (const row of rows) {
      expect(row.rankerVersion).toBe(MATCH_RANKER_VERSION_DENSE);
    }
  });

  it("never sends a `@@@` nor a `<=>` statement across a full match call (statement spy)", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());
    await warm();

    const proposals = await matchJobsForPerson(spyDb, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    // Non-vacuous: the call read, proposed, and logged through the spy.
    expect(proposals.length).toBeGreaterThan(0);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.some((statement) => statement.includes("match_rankings"))).toBe(true);
    for (const statement of statements) {
      expect(statement).not.toContain("@@@");
      expect(statement).not.toContain("<=>");
    }
  });

  it("the serve never probes the capability: zero pg_extension statements across both directions — the mode is the stored rows' retrievers", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    await warm();
    const isProbe = (statement: string) => statement.includes("pg_extension");

    const jobsForPerson = await matchJobsForPerson(spyDb, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    const personsForJob = await matchPersonsForJob(
      spyDb,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );
    // Non-vacuous: both directions served through the spy.
    expect(jobsForPerson.length).toBeGreaterThan(0);
    expect(personsForJob.length).toBeGreaterThan(0);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter(isProbe)).toHaveLength(0);
    // …and the memo stayed un-probed: nothing in the serve path consulted it.
    expect(statements.some((statement) => statement.includes("match_rankings"))).toBe(true);
  });

  it("hasBm25Capability reports false on this database, memoized (restart-only invalidation)", async () => {
    await withTransaction(t.db, async (tx) => {
      expect(await hasBm25Capability(tx)).toBe(false);
      // `false` is memoized too (`??=` never re-probes a settled answer).
      expect(await hasBm25Capability(tx)).toBe(false);
    });
  });
});
