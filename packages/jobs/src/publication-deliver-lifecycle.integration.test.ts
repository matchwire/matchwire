import { generateKeyPairSync } from "node:crypto";
import { sweepExpiredJobPublications } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { INDEXNOW_ENDPOINT } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runPublicationDeliver } from "./publication-deliver";
import {
  createGoogleIndexingDestination,
  GOOGLE_INDEXING_PUBLISH_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
} from "./publication-destination-google";
import { indexNowDestination } from "./publication-destination-indexnow";
import {
  announce,
  changeJob,
  fakeWeb,
  jobUrl,
  OPEN_ENV,
  receiptsOf,
  seedOrganization,
  seedPublicJob,
} from "./testing/publication-delivery-world";

/**
 * A job's whole public life through both real destinations, against a real
 * database with the web and the two endpoints stood in for (AC26): every
 * change reaches each destination as what the job is at that moment, and
 * changes made while no fire ran reach it as the job's latest state, once.
 */

const ENV = {
  ...OPEN_ENV,
  MW_INDEXNOW_KEY: "indexnow-key-for-tests-0001",
  MW_GOOGLE_INDEXING_CREDENTIALS: JSON.stringify({
    type: "service_account",
    client_email: "job-indexing@example-project.iam.gserviceaccount.com",
    private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString(),
    token_uri: GOOGLE_TOKEN_ENDPOINT,
  }),
};

let t: TestDb;
let org: string;
let web: ReturnType<typeof fakeWeb>;
let destinations: ReturnType<typeof createGoogleIndexingDestination>[];

const fire = () => runPublicationDeliver(t.db, { env: ENV, fetch: web.fetch, destinations });
const bodies = (url: string) =>
  web.posts.filter((post) => post.url === url).map((post) => JSON.parse(post.body));
/** What Google was told, in order, as `<type> <job id>`. */
const toldGoogle = () =>
  bodies(GOOGLE_INDEXING_PUBLISH_ENDPOINT).map(
    ({ url, type }) => `${type} ${String(url).split("/").at(-1)}`,
  );
/** The URL lists IndexNow was sent, in order. */
const toldIndexNow = () => bodies(INDEXNOW_ENDPOINT).map(({ urlList }) => urlList);

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  org = await seedOrganization(t.db);
  web = fakeWeb(t.db);
  web.answer(INDEXNOW_ENDPOINT, () => new Response(null, { status: 200 }));
  web.answer(GOOGLE_TOKEN_ENDPOINT, () => Response.json({ access_token: "t", expires_in: 3600 }));
  web.answer(GOOGLE_INDEXING_PUBLISH_ENDPOINT, () => Response.json({}));
  destinations = [indexNowDestination, createGoogleIndexingDestination()];
});

describe("a job's public life, delivered (AC26)", () => {
  it("tells both destinations of every change, as what the job is at that moment", async () => {
    // Granted: the job is public.
    const jobId = await seedPublicJob(t.db, org);
    await fire();
    const steps: [string, "URL_UPDATED" | "URL_DELETED", () => Promise<unknown>][] = [
      ["its content is saved", "URL_UPDATED", async () => undefined],
      ["the seat goes on hold", "URL_DELETED", () => changeJob(t.db, jobId, "hold")],
      ["the seat reopens", "URL_UPDATED", () => changeJob(t.db, jobId, "open")],
      ["the recruitment closes", "URL_DELETED", () => changeJob(t.db, jobId, "close")],
      ["it is reopened", "URL_UPDATED", () => changeJob(t.db, jobId, "open")],
      ["the deadline passes", "URL_DELETED", () => changeJob(t.db, jobId, "expire")],
      ["the deadline is extended", "URL_UPDATED", () => changeJob(t.db, jobId, "extend")],
      ["the permission is withdrawn", "URL_DELETED", () => changeJob(t.db, jobId, "withdraw")],
      ["it is granted again", "URL_UPDATED", () => changeJob(t.db, jobId, "regrant")],
      [
        "the job is deleted",
        "URL_DELETED",
        () => t.db.execute(sql`DELETE FROM jobs WHERE id = ${jobId}`),
      ],
    ];
    const expected = [`URL_UPDATED ${jobId}`];
    for (const [step, type, change] of steps) {
      await change();
      // The deadline's event is the sweep's; the deletion's is the trigger's; a choke writes the rest.
      if (step === "the deadline passes") await sweepExpiredJobPublications(t.db);
      else if (step !== "the job is deleted") await announce(t.db, org, jobId);
      await fire();
      expected.push(`${type} ${jobId}`);
      expect(toldGoogle(), step).toEqual(expected);
      expect(toldIndexNow(), step).toEqual(expected.map(() => [jobUrl(jobId)]));
    }
    // Eleven versions, each accepted once by each destination, in the state it was in.
    const receipts = await receiptsOf(t.db, jobId);
    expect(receipts).toHaveLength(22);
    for (const destination of ["google_indexing", "indexnow"]) {
      expect(
        receipts
          .filter((row) => row.destination === destination)
          .map((row) => `${row.v}:${row.notification}:${row.status}`),
      ).toEqual(
        expected.map(
          (line, index) =>
            `${index + 1}:${line.startsWith("URL_UPDATED") ? "updated" : "removed"}:accepted`,
        ),
      );
    }
    // Nothing is left to say.
    const posts = web.posts.length;
    await fire();
    expect(web.posts).toHaveLength(posts);
  });

  it("folds the changes made while no fire ran into each job's latest state, told once", async () => {
    const closed = await seedPublicJob(t.db, org);
    await announce(t.db, org, closed);
    for (const change of ["hold", "open", "close"] as const) {
      await changeJob(t.db, closed, change);
      await announce(t.db, org, closed);
    }
    const reopened = await seedPublicJob(t.db, org);
    for (const change of ["close", "open"] as const) {
      await changeJob(t.db, reopened, change);
      await announce(t.db, org, reopened);
    }
    await fire();
    expect(toldGoogle()).toEqual([`URL_DELETED ${closed}`, `URL_UPDATED ${reopened}`]);
    expect(toldIndexNow()).toEqual([[jobUrl(closed), jobUrl(reopened)]]);
    // One receipt per destination per job, at the job's newest version.
    expect((await receiptsOf(t.db, closed)).map((row) => row.v)).toEqual([5, 5]);
    expect((await receiptsOf(t.db, reopened)).map((row) => row.v)).toEqual([3, 3]);
  });
});
