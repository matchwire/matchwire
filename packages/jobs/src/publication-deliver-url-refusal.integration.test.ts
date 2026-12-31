import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PublicationDeliveryAttentionError, runPublicationDeliver } from "./publication-deliver";
import {
  fakeWeb,
  OPEN_ENV,
  receiptsOf,
  recordingDestination,
  seedOrganization,
  seedPublicJob,
} from "./testing/publication-delivery-world";

// A stored job id always builds this deployment's public job URL, so the
// refusal cannot be reached from data. The rule is replaced here to show what
// the fire does should it ever answer "this is not that URL" (AC10).
vi.mock("./publication-delivery-rules", async (original) => ({
  ...(await original<typeof import("./publication-delivery-rules")>()),
  publicJobNoticeUrl: () => null,
}));

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

it("a URL the rule refuses is neither fetched nor sent: the receipt gives up as url_refused", async () => {
  await truncateAll(t.db);
  const jobId = await seedPublicJob(t.db, await seedOrganization(t.db));
  const web = fakeWeb(t.db);
  const indexnow = recordingDestination("indexnow");
  const fired = runPublicationDeliver(t.db, {
    env: OPEN_ENV,
    fetch: web.fetch,
    destinations: [indexnow.destination],
  });
  await expect(fired).rejects.toBeInstanceOf(PublicationDeliveryAttentionError);
  await expect(fired).rejects.toThrow("indexnow failed=1 url_refused=1");
  expect([web.requests, indexnow.sends]).toEqual([[], []]);
  expect(await receiptsOf(t.db, jobId)).toMatchObject([
    { status: "failed", outcome: "url_refused", attempts: 0 },
  ]);
});
