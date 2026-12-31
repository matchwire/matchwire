import { generateKeyPairSync } from "node:crypto";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runPublicationDeliver } from "./publication-deliver";
import {
  createGoogleIndexingDestination,
  GOOGLE_INDEXING_PUBLISH_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
} from "./publication-destination-google";
import {
  announce,
  changeJob,
  fakeWeb,
  jobUrl,
  OPEN_ENV,
  receiptsOf,
  recordingDestination,
  seedOrganization,
  seedPublicJob,
} from "./testing/publication-delivery-world";

// Today every public job carries JobPosting markup: the readiness rule that
// makes a job public requires a work location in Japan, which is what the
// projector needs. That is another module's rule, free to loosen, so the
// projector is replaced here to yield no markup for chosen jobs and show what
// Google's destination does then (AC23).
const unmarkedJobs = vi.hoisted(() => new Set<string>());
vi.mock("@matchwire/schema", async (original) => {
  const actual = await original<typeof import("@matchwire/schema")>();
  const toGoogleJobPosting: typeof actual.toGoogleJobPosting = (model, page) =>
    unmarkedJobs.has(model.jobId) ? null : actual.toGoogleJobPosting(model, page);
  return { ...actual, toGoogleJobPosting };
});

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

it("a public job without JobPosting markup is unneeded for Google with no call, while IndexNow still hears of it", async () => {
  await truncateAll(t.db);
  const org = await seedOrganization(t.db);
  const unmarked = await seedPublicJob(t.db, org);
  const marked = await seedPublicJob(t.db, org);
  unmarkedJobs.add(unmarked);
  const web = fakeWeb(t.db);
  web.answer(GOOGLE_TOKEN_ENDPOINT, () => Response.json({ access_token: "t", expires_in: 3600 }));
  web.answer(GOOGLE_INDEXING_PUBLISH_ENDPOINT, () => Response.json({}));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const credentials = JSON.stringify({
    type: "service_account",
    client_email: "job-indexing@example-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: GOOGLE_TOKEN_ENDPOINT,
  });
  const indexnow = recordingDestination("indexnow");
  const google = createGoogleIndexingDestination();
  const fire = () =>
    runPublicationDeliver(t.db, {
      env: { ...OPEN_ENV, MW_GOOGLE_INDEXING_CREDENTIALS: credentials },
      fetch: web.fetch,
      destinations: [google, indexnow.destination],
    });
  const published = () =>
    web.posts
      .filter((post) => post.url === GOOGLE_INDEXING_PUBLISH_ENDPOINT)
      .map((post) => JSON.parse(post.body));

  await fire();
  expect(published()).toEqual([{ url: jobUrl(marked), type: "URL_UPDATED" }]);
  expect(await receiptsOf(t.db, unmarked)).toMatchObject([
    { destination: "google_indexing", status: "unneeded", outcome: null, attempts: 0 },
    { destination: "indexnow", status: "accepted" },
  ]);
  const heard = indexnow.sends.flat().map((notice) => notice.url);
  expect(heard.sort()).toEqual([jobUrl(unmarked), jobUrl(marked)].sort());
  // Settled: a second fire asks Google nothing about it.
  await fire();
  expect(published()).toHaveLength(1);
  // Once that job stops being public, Google is told so like any other.
  await changeJob(t.db, unmarked, "close");
  await announce(t.db, org, unmarked);
  await fire();
  expect(published().at(-1)).toEqual({ url: jobUrl(unmarked), type: "URL_DELETED" });
});
