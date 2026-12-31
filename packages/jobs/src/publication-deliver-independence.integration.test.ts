import {
  getPublicJobFace,
  listPublicJobIndexPage,
  listPublicJobSitemapBoundaries,
  listPublicJobSitemapPage,
  recordInterest,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PublicationDeliveryAttentionError, runPublicationDeliver } from "./publication-deliver";
import {
  announce,
  changeJob,
  fakeWeb,
  OPEN_ENV,
  receiptsOf,
  recordingDestination,
  seedOrganization,
  seedPublicJob,
} from "./testing/publication-delivery-world";

/**
 * The product does not depend on the delivery (ADR-0251, AC17): with every
 * notice given up at both destinations, the public judgement, the sitemap,
 * the anonymous index, a person's interest and the outbox writer answer
 * exactly as they did before any fire ran.
 */

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

it("with every receipt failed at both destinations, the public reads and the product's writes are unchanged", async () => {
  await truncateAll(t.db);
  const org = await seedOrganization(t.db);
  const jobId = await seedPublicJob(t.db, org);
  const reads = async () => ({
    face: await getPublicJobFace(t.db, jobId),
    boundaries: await listPublicJobSitemapBoundaries(t.db, { pageSize: 10 }),
    sitemap: await listPublicJobSitemapPage(t.db, { fromJobId: jobId, limit: 10 }),
    index: await listPublicJobIndexPage(t.db, { offset: 0, limit: 10 }),
  });
  const before = await reads();
  expect(before.face.kind).toBe("public");
  expect(before.sitemap.map((entry) => entry.jobId)).toEqual([jobId]);

  const rejecting = (name: "indexnow" | "google_indexing") =>
    recordingDestination(name, { answer: () => ({ outcome: "rejected" }) });
  const destinations = [rejecting("indexnow"), rejecting("google_indexing")];
  const web = fakeWeb(t.db);
  await expect(
    runPublicationDeliver(t.db, {
      env: OPEN_ENV,
      fetch: web.fetch,
      destinations: destinations.map((entry) => entry.destination),
    }),
  ).rejects.toBeInstanceOf(PublicationDeliveryAttentionError);
  expect((await receiptsOf(t.db)).map((row) => [row.destination, row.status])).toEqual([
    ["google_indexing", "failed"],
    ["indexnow", "failed"],
  ]);

  expect(await reads()).toEqual(before);
  // A person's interest in the job is recorded as on any day.
  const [person] = (
    await t.db.execute<{ token: string }>(
      sql`INSERT INTO persons (name, resume) VALUES ('Taro Candidate', ${JSON.stringify({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate" },
      })}::jsonb) RETURNING subject_token AS token`,
    )
  ).rows;
  const token = (person as { token: string }).token;
  const { interest } = await recordInterest(
    t.db,
    { organizationId: org },
    { actorToken: token, direction: "person_to_job", kind: "saved", personToken: token, jobId },
  );
  expect(interest.jobId).toBe(jobId);
  // A choke that closes the job still appends the next event, and the page follows at once.
  await changeJob(t.db, jobId, "close");
  expect(await announce(t.db, org, jobId)).toMatchObject({
    publicVersion: 2,
    kind: "removed",
  });
  expect((await getPublicJobFace(t.db, jobId)).kind).toBe("closed");
  expect(await listPublicJobSitemapPage(t.db, { fromJobId: jobId, limit: 10 })).toEqual([]);
});
