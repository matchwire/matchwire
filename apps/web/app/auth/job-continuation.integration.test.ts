import { closeDb, getDb, interests, jobs, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveJobContinuation } from "./job-continuation.server";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousUrl: string | undefined;
let org: string;

/** Externally ready: the recruiting-entity items plus a Japan work location. */
const READY = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Design and operate search and matching infrastructure.",
  hiringOrganization: {
    name: "VRT Discovery Ltd.",
    address: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo",
  },
  contact: { email: "careers@vrt-find.example" },
  employmentType: "FULL_TIME",
  jobLocations: ["JP-13"],
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
  laborConditions: { placeOfWork: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo" },
};

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  org = first(await t.db.insert(organizations).values({ name: "owner" }).returning()).id;
});

interface Seed {
  /** `market-only` = a permission row without the indexable grant. */
  permission?: "market-only" | "indexable";
  /** The requisition seat; omitted = no seat row (the implicit open seat). */
  requisition?: "closed";
}

async function seedJob(seed: Seed = {}): Promise<string> {
  const [row] = (
    await t.db.execute<{
      id: string;
    }>(sql`INSERT INTO jobs (organization_id, title, posting, published_at)
      VALUES (${org}, 'job', ${JSON.stringify(READY)}::jsonb,
        statement_timestamp() - interval '7 days')
      RETURNING id`)
  ).rows;
  const jobId = (row as { id: string }).id;
  await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting)
    VALUES (${org}, ${jobId}, 1, ${JSON.stringify(READY)}::jsonb)`);
  if (seed.requisition !== undefined) {
    await t.db.execute(sql`INSERT INTO requisitions (organization_id, job_id, state)
      VALUES (${org}, ${jobId}, ${seed.requisition})`);
  }
  if (seed.permission === "market-only") {
    await t.db.execute(sql`INSERT INTO job_external_publications (job_id, organization_id)
      VALUES (${jobId}, ${org})`);
    return jobId;
  }
  await t.db.execute(sql`INSERT INTO job_external_publications
    (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through)
    VALUES (${jobId}, ${org}, 'indexable', 1, 1, statement_timestamp() - interval '7 days',
      statement_timestamp() + interval '30 days')`);
  return jobId;
}

/** The tables R6 names plus the ones the seed touches — what a read on the entrance must never grow. */
async function rowCounts() {
  const count = async (table: string) =>
    Number(
      (
        (await t.db.execute<{ n: string }>(sql`SELECT count(*)::text AS n FROM ${sql.raw(table)}`))
          .rows[0] as { n: string }
      ).n,
    );
  return {
    jobs: (await t.db.select().from(jobs)).length,
    interests: (await t.db.select().from(interests)).length,
    persons: (await t.db.select().from(persons)).length,
    disclosures: await count("disclosure_events"),
    legalAcceptances: await count("legal_acceptances"),
    verifications: await count("candidate_auth_verifications"),
    permissions: await count("job_external_publications"),
    requisitions: await count("requisitions"),
  };
}

const resolve = (jobId: string) => resolveJobContinuation(getDb(), `/search/${jobId}`);

describe("resolveJobContinuation uses the same four outcomes as anonymous job access", () => {
  it("returns the public title, company and link for an open job approved for indexing", async () => {
    const jobId = await seedJob();
    const before = await rowCounts();
    expect(await resolve(jobId)).toEqual({
      jobId,
      face: "public",
      title: READY.title,
      organizationName: READY.hiringOrganization.name,
      publicHref: `/public/jobs/${jobId}`,
    });
    expect(await rowCounts()).toEqual(before);
  });

  it("returns the closed outcome when hiring has closed", async () => {
    const closed = await seedJob({ requisition: "closed" });
    const before = await rowCounts();
    expect(await resolve(closed)).toMatchObject({
      jobId: closed,
      face: "closed",
      title: READY.title,
      organizationName: READY.hiringOrganization.name,
      publicHref: `/public/jobs/${closed}`,
    });
    expect(await rowCounts()).toEqual(before);
  });

  it("returns null for marketplace jobs without permission to keep their titles off the sign-in page (D-079)", async () => {
    const marketOnly = await seedJob({ permission: "market-only" });
    const before = await rowCounts();
    expect(await resolve(marketOnly)).toBeNull();
    expect(await rowCounts()).toEqual(before);
  });
});
