import { randomUUID } from "node:crypto";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runPublicationExpirySweep } from "./job-publication-expiry-sweep";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * `publication:expiry_sweep` (ADR-0234, AC12) against a real database: the
 * reached deadlines whose series still ends on `updated` get one `removed`
 * event each, a second fire writes nothing, a series already ended
 * (withdrawn) is left alone. Every instant is DB-clock-relative — no date
 * literal.
 */

let t: TestDb;
let org: string;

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

/** A granted, announced job whose deadline sits `offset` from the DB clock; `ended` closes the series first. */
async function seedAnnounced(offset: string, ended = false): Promise<string> {
  const jobId = randomUUID();
  await t.db.execute(sql`INSERT INTO jobs (id, organization_id, title, posting, published_at)
    VALUES (${jobId}, ${org}, 'job', ${JSON.stringify(READY)}::jsonb, statement_timestamp() - interval '7 days')`);
  await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting)
    VALUES (${org}, ${jobId}, 1, ${JSON.stringify(READY)}::jsonb)`);
  await t.db.execute(sql`INSERT INTO job_external_publications
    (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through, stop_reason)
    VALUES (${jobId}, ${org}, ${ended ? "market-only" : "indexable"}, ${ended ? 2 : 1}, 1,
      statement_timestamp() - interval '7 days', statement_timestamp() + ${offset}::interval,
      ${ended ? "withdrawn" : null})`);
  await t.db.execute(sql`INSERT INTO job_publication_outbox
    (job_id, organization_id, public_version, kind)
    VALUES (${jobId}, ${org}, 1, 'updated')`);
  if (ended) {
    await t.db.execute(sql`INSERT INTO job_publication_outbox
      (job_id, organization_id, public_version, kind)
      VALUES (${jobId}, ${org}, 2, 'removed')`);
  }
  return jobId;
}

async function series(jobId: string): Promise<string[]> {
  return (
    await t.db.execute<{ line: string }>(
      sql`SELECT public_version || ':' || kind AS line
        FROM job_publication_outbox WHERE job_id = ${jobId} ORDER BY public_version`,
    )
  ).rows.map((row) => (row as { line: string }).line);
}

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  org = randomUUID();
  await t.db.execute(sql`INSERT INTO organizations (id, name) VALUES (${org}, 'owner')`);
});

describe("publication:expiry_sweep", () => {
  it("three reached deadlines get removed, two future ones do not, an ended series is left alone; the second fire writes nothing", async () => {
    const expired = [
      await seedAnnounced("-1 second"),
      await seedAnnounced("-1 hour"),
      await seedAnnounced("-30 days"),
    ];
    const future = [await seedAnnounced("1 hour"), await seedAnnounced("30 days")];
    const withdrawn = await seedAnnounced("-1 hour", true);

    expect(await runPublicationExpirySweep(t.db)).toEqual({ removed: 3 });
    for (const jobId of expired) {
      expect(await series(jobId), jobId).toEqual(["1:updated", "2:removed"]);
    }
    for (const jobId of future) {
      expect(await series(jobId), jobId).toEqual(["1:updated"]);
    }
    expect(await series(withdrawn)).toEqual(["1:updated", "2:removed"]);

    expect(await runPublicationExpirySweep(t.db)).toEqual({ removed: 0 });
    for (const jobId of expired) {
      expect(await series(jobId), jobId).toHaveLength(2);
    }
  });
});
