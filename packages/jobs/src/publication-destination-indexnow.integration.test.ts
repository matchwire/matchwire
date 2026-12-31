import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { INDEXNOW_ENDPOINT } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PublicationDeliveryAttentionError, runPublicationDeliver } from "./publication-deliver";
import { indexNowDestination } from "./publication-destination-indexnow";
import {
  changeJob,
  fakeWeb,
  jobUrl,
  OPEN_ENV,
  ORIGIN,
  receiptsOf,
  seedOrganization,
  seedPublicJob,
} from "./testing/publication-delivery-world";

/**
 * IndexNow as a destination (AC20): a fire's confirmed URLs leave in one POST
 * that names this host, its key and the key's own file on this origin
 * (`/<key>.txt`); the answer is recorded on every notice of the batch; no key
 * is dark, a value no host may serve is a misconfiguration, and the key is
 * written nowhere but that POST's body.
 */

const KEY = "indexnow-key-for-tests-0001";

let t: TestDb;
let org: string;
let web: ReturnType<typeof fakeWeb>;

const fire = (key: string | undefined, status = 200, headers: Record<string, string> = {}) => {
  web.answer(INDEXNOW_ENDPOINT, () => new Response("ignored", { status, headers }));
  return runPublicationDeliver(t.db, {
    env: { ...OPEN_ENV, MW_INDEXNOW_KEY: key },
    fetch: web.fetch,
    random: () => 0.5,
    destinations: [indexNowDestination],
  });
};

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
});

describe("the IndexNow destination (AC20)", () => {
  it("sends every confirmed URL in one POST naming the host, the key and the key file on this origin", async () => {
    const live = [await seedPublicJob(t.db, org), await seedPublicJob(t.db, org)];
    const gone = await seedPublicJob(t.db, org);
    await changeJob(t.db, gone, "close");
    expect(await fire(KEY)).toEqual({ tallies: { indexnow: { accepted: 3 } }, thrown: {} });
    expect(web.posts).toHaveLength(1);
    const [post] = web.posts;
    expect(post?.url).toBe("https://api.indexnow.org/indexnow");
    expect(post?.headers).toEqual({ "content-type": "application/json; charset=utf-8" });
    // An update and a removal are the same request: the body is URLs and nothing else.
    expect(JSON.parse(post?.body ?? "")).toEqual({
      host: "jobs.example.com",
      key: KEY,
      keyLocation: `${ORIGIN}/${KEY}.txt`,
      urlList: [...live, gone].map(jobUrl),
    });
    expect(await receiptsOf(t.db)).toMatchObject([
      { status: "accepted", outcome: "accepted", attempts: 1 },
      { status: "accepted", outcome: "accepted", attempts: 1 },
      { status: "accepted", outcome: "accepted", attempts: 1 },
    ]);
    // Settled: the next fire neither fetches a page nor posts.
    const requests = web.requests.length;
    await fire(KEY);
    expect(web.requests).toHaveLength(requests);
  });

  it.each([
    [202, "accepted", "accepted_key_pending"],
    [400, "failed", "rejected"],
    [403, "pending", "unauthorized"],
    [422, "pending", "unauthorized"],
    [429, "pending", "rate_limited"],
    [503, "pending", "server_error"],
  ] as const)(
    "records HTTP %i on every notice of the batch as %s / %s",
    async (status, state, outcome) => {
      await seedPublicJob(t.db, org);
      await seedPublicJob(t.db, org);
      const fired = fire(KEY, status, { "Retry-After": "120" });
      if (state === "accepted" || outcome === "rate_limited" || outcome === "server_error") {
        await fired;
      } else {
        await expect(fired).rejects.toBeInstanceOf(PublicationDeliveryAttentionError);
      }
      expect(web.posts).toHaveLength(1);
      expect(await receiptsOf(t.db)).toMatchObject([
        { status: state, outcome },
        { status: state, outcome },
      ]);
    },
  );

  it("records no answer — a network failure — as a server error", async () => {
    await seedPublicJob(t.db, org);
    web.answer(INDEXNOW_ENDPOINT, () => {
      throw new TypeError("fetch failed");
    });
    await runPublicationDeliver(t.db, {
      env: { ...OPEN_ENV, MW_INDEXNOW_KEY: KEY },
      fetch: web.fetch,
      destinations: [indexNowDestination],
    });
    expect(await receiptsOf(t.db)).toMatchObject([
      { status: "pending", outcome: "server_error", attempts: 1 },
    ]);
  });

  it.each([[undefined], [""], ["  "]])(
    "is dark without a key (%j): no request, no receipt",
    async (key) => {
      await seedPublicJob(t.db, org);
      expect(await fire(key)).toEqual({ tallies: {}, thrown: {} });
      expect([web.requests, await receiptsOf(t.db)]).toEqual([[], []]);
    },
  );

  it.each([["short"], ["has_underscore"], [`${KEY}/x`], ["indexnow-key"]])(
    "is misconfigured with a value no host may serve (%s): no request, no receipt, and the fire fails",
    async (key) => {
      await seedPublicJob(t.db, org);
      await expect(fire(key)).rejects.toThrow(
        "publication:deliver needs attention: indexnow misconfigured=1",
      );
      expect([web.requests, await receiptsOf(t.db)]).toEqual([[], []]);
    },
  );

  it("writes the key into the POST's body and nowhere else: no receipt column, no log line, no failure text", async () => {
    const written: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => {
        written.push(
          parts.map((part) => (part instanceof Error ? part.stack : String(part))).join(" "),
        );
      }),
    );
    try {
      await seedPublicJob(t.db, org);
      await fire(KEY);
      await seedPublicJob(t.db, org);
      const refused = await fire(KEY, 403).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(PublicationDeliveryAttentionError);
      written.push(String((refused as Error).stack), JSON.stringify(refused));
      const misconfigured = await fire("indexnow-key").then(
        () => undefined,
        (error: unknown) => error,
      );
      written.push(String((misconfigured as Error).stack));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // Not vacuous: the key did leave, in both POST bodies, and receipts exist.
    expect(web.posts.map((post) => (JSON.parse(post.body) as { key: string }).key)).toEqual([
      KEY,
      KEY,
    ]);
    const { rows } = await t.db.execute<{ row: string }>(
      sql`SELECT row_to_json(d)::text AS row FROM job_publication_deliveries d`,
    );
    const receipts = rows.map(({ row }) => row);
    expect(receipts.length).toBeGreaterThanOrEqual(2);
    for (const text of [...receipts, ...written]) expect(text).not.toContain(KEY);
  });
});
