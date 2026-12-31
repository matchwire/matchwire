import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  PublicationDeliveryAttentionError,
  type PublicationDeliverDeps,
  runPublicationDeliver,
} from "./publication-deliver";
import type { PublicationDestination } from "./publication-destination";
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

/**
 * One fire of the publication delivery against a real database, with the
 * served page and the destinations injected (ADR-0251): a closed gate does
 * nothing (AC7); the current read decides what is said (AC8); nothing leaves
 * before the served page shows it (AC9); a removal is told once and an update
 * once per version (AC11); the limits hold with removals first (AC12); a
 * rate limit and a server error settle their receipt (AC13), while the other
 * outcomes' receipts are read by each destination's own test; the
 * destinations do not affect each other (AC14); and a fire that needs a human
 * fails after its receipts are written, saying nothing secret (AC15).
 */

let t: TestDb;
let org: string;
let web: ReturnType<typeof fakeWeb>;

const fire = (destinations: PublicationDestination[], deps: PublicationDeliverDeps = {}) =>
  runPublicationDeliver(t.db, {
    env: OPEN_ENV,
    fetch: web.fetch,
    random: () => 0.5,
    destinations,
    ...deps,
  });

const seed = () => seedPublicJob(t.db, org);
const updated = (jobId: string) => ({ url: jobUrl(jobId), notification: "updated" });
const removed = (jobId: string) => ({ url: jobUrl(jobId), notification: "removed" });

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

describe("the deployment's gate (AC7)", () => {
  it("a development deployment fetches nothing, sends nothing, writes nothing and says nothing", async () => {
    await seed();
    const indexnow = recordingDestination("indexnow");
    const lines: string[] = [];
    const env = { ...OPEN_ENV, NODE_ENV: "development" };
    const result = await fire([indexnow.destination], { env, log: (line) => lines.push(line) });
    expect(result).toEqual({ tallies: {}, thrown: {} });
    expect([web.requests, indexnow.sends, await receiptsOf(t.db), lines]).toEqual([[], [], [], []]);
  });
});

describe("what is said comes from the current read (AC8)", () => {
  it("announces a removal for an `updated` event whose job is no longer public, and an update for a `removed` event whose job is public again", async () => {
    const closedSince = await seed();
    await changeJob(t.db, closedSince, "close");
    const reopenedSince = await seed();
    await changeJob(t.db, reopenedSince, "hold");
    await announce(t.db, org, reopenedSince);
    await changeJob(t.db, reopenedSince, "open");
    const indexnow = recordingDestination("indexnow");
    await fire([indexnow.destination]);
    // The removal's EVENT still orders it first; what each notice says is the read.
    expect(indexnow.sends).toEqual([[updated(reopenedSince), removed(closedSince)]]);
    expect(await receiptsOf(t.db, closedSince)).toMatchObject([
      { v: 1, notification: "removed", status: "accepted" },
    ]);
    expect(await receiptsOf(t.db, reopenedSince)).toMatchObject([
      { v: 2, notification: "updated", status: "accepted" },
    ]);
  });

  it("never announces an update for a job withdrawn after it became a candidate", async () => {
    const first = await seed();
    const withdrawnMidFire = await seed();
    web.duringNextRequest(() => changeJob(t.db, withdrawnMidFire, "withdraw"));
    const indexnow = recordingDestination("indexnow");
    await fire([indexnow.destination]);
    expect(indexnow.sends).toEqual([[updated(first), removed(withdrawnMidFire)]]);
  });
});

describe("the served page is confirmed before anything is sent (AC9)", () => {
  it("sends an update on 200 without noindex, and a removal on 404, 410 or 200 with noindex", async () => {
    const live = await seed();
    const gone: string[] = [];
    for (const change of ["withdraw", "close", "hold"] as const) {
      const jobId = await seed();
      await changeJob(t.db, jobId, change);
      gone.push(jobId);
    }
    const indexnow = recordingDestination("indexnow");
    await fire([indexnow.destination]);
    expect(indexnow.sends).toEqual([[updated(live), ...gone.map(removed)]]);
    expect(web.requests).toEqual([live, ...gone].map((jobId) => `GET ${jobUrl(jobId)}`));
  });

  it("sends nothing while the page shows something else, and keeps the job owed", async () => {
    const cases = [
      ["close", "unreachable"], // not public, and the page could not be read
      [null, { status: 200, robots: "noindex" }], // public, yet served as noindex
    ] as const;
    for (const [change, served] of cases) {
      const jobId = await seed();
      if (change !== null) await changeJob(t.db, jobId, change);
      web.serve(jobId, served);
    }
    const indexnow = recordingDestination("indexnow");
    expect(await fire([indexnow.destination])).toEqual({
      tallies: { indexnow: { page_unconfirmed: cases.length } },
      thrown: {},
    });
    expect(indexnow.sends).toEqual([]);
    const receipts = await receiptsOf(t.db);
    expect(receipts).toHaveLength(cases.length);
    for (const receipt of receipts) {
      expect(receipt).toMatchObject({
        status: "pending",
        outcome: "page_unconfirmed",
        attempts: 1,
      });
    }
  });

  it("fetches a job's page once per fire, whichever destinations ask", async () => {
    const jobId = await seed();
    const destinations = [
      recordingDestination("indexnow"),
      recordingDestination("google_indexing"),
    ];
    await fire(destinations.map((entry) => entry.destination));
    expect(web.requests).toEqual([`GET ${jobUrl(jobId)}`]);
    for (const entry of destinations) expect(entry.sends).toEqual([[updated(jobId)]]);
  });
});

describe("a removal is told once, an update once per version (AC11)", () => {
  it("settles a removal after an accepted removal as unneeded with no call, and a second fire calls nobody", async () => {
    const jobId = await seed();
    const indexnow = recordingDestination("indexnow");
    const again = () => fire([indexnow.destination]);
    await again();
    await changeJob(t.db, jobId, "close");
    await announce(t.db, org, jobId);
    await again();
    expect(indexnow.sends).toEqual([[updated(jobId)], [removed(jobId)]]);
    const calls = web.requests.length;

    // The deadline's sweep after the close, then the job's deletion: both `removed`.
    await changeJob(t.db, jobId, "open");
    await announce(t.db, org, jobId);
    await again();
    await changeJob(t.db, jobId, "expire");
    await announce(t.db, org, jobId);
    await again();
    await t.db.execute(sql`DELETE FROM jobs WHERE id = ${jobId}`);
    expect(await again()).toEqual({ tallies: { indexnow: { unneeded: 1 } }, thrown: {} });
    expect(indexnow.sends.slice(2)).toEqual([[updated(jobId)], [removed(jobId)]]);
    expect(await receiptsOf(t.db, jobId)).toMatchObject([
      { v: 1, notification: "updated", status: "accepted" },
      { v: 2, notification: "removed", status: "accepted" },
      { v: 3, notification: "updated", status: "accepted" },
      { v: 4, notification: "removed", status: "accepted" },
      { v: 5, notification: "removed", status: "unneeded", outcome: null, attempts: 0 },
    ]);
    const settled = [web.requests.length, indexnow.sends.length];
    expect(await again()).toEqual({ tallies: {}, thrown: {} });
    expect([web.requests.length, indexnow.sends.length]).toEqual(settled);
    expect(settled[0]).toBe(calls + 2);
  });

  it("asks the destination before the page is fetched, and writes nothing for `later`", async () => {
    const [unneeded, later, sent] = [await seed(), await seed(), await seed()];
    const answers = ["unneeded", "later", "send"] as const;
    let asked = 0;
    const google = recordingDestination("google_indexing", {
      admit: ({ notification, face }) => {
        expect([notification, face.kind]).toEqual(["updated", "public"]);
        asked += 1;
        return answers[asked - 1] ?? "send";
      },
    });
    await fire([google.destination]);
    expect(web.requests).toEqual([`GET ${jobUrl(sent)}`]);
    expect(google.sends).toEqual([[updated(sent)]]);
    expect(await receiptsOf(t.db, unneeded)).toMatchObject([{ status: "unneeded" }]);
    expect(await receiptsOf(t.db, later)).toEqual([]);
  });
});

describe("the limits (AC12)", () => {
  it("takes no more than the limit, removals first, and leaves the rest owed", async () => {
    const live = [await seed(), await seed(), await seed()];
    const gone: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const jobId = await seed();
      await changeJob(t.db, jobId, "close");
      await announce(t.db, org, jobId);
      gone.push(jobId);
    }
    const indexnow = recordingDestination("indexnow", { batchSize: 2 });
    await fire([indexnow.destination], { maxCandidates: 4 });
    expect(indexnow.sends).toEqual([
      [removed(gone[0] as string), removed(gone[1] as string)],
      [removed(gone[2] as string), updated(live[0] as string)],
    ]);
    expect(await receiptsOf(t.db)).toHaveLength(4);
    await fire([indexnow.destination], { maxCandidates: 4 });
    expect(indexnow.sends.slice(2)).toEqual([
      [updated(live[1] as string), updated(live[2] as string)],
    ]);
  });

  it("starts no new candidate once the time budget is spent, and sends what it had confirmed", async () => {
    const jobs = [await seed(), await seed(), await seed()];
    const minutes = (value: number) => value * 60_000;
    // The clock is read twice at the start, then before each candidate.
    const clock = (readings: number[]) => () => minutes(readings.shift() ?? 99);
    const one = recordingDestination("indexnow", { batchSize: 1 });
    await fire([one.destination], { now: clock([0, 0, 0, 3.9, 4]) });
    expect(one.sends).toEqual([[updated(jobs[0] as string)], [updated(jobs[1] as string)]]);
    expect(web.requests).toHaveLength(2);
    expect(await receiptsOf(t.db, jobs[2])).toEqual([]);
    // A batch that was still filling when the time ran out leaves in one send.
    await t.db.execute(sql`TRUNCATE job_publication_deliveries`);
    const batched = recordingDestination("indexnow");
    await fire([batched.destination], { now: clock([0, 0, 0, 3.9, 4]) });
    expect(batched.sends).toEqual([[updated(jobs[0] as string), updated(jobs[1] as string)]]);
    expect(await receiptsOf(t.db)).toHaveLength(2);
  });
});

describe("a rate limit and a server error settle their receipt (AC13)", () => {
  const failing = (fired: Promise<unknown>) =>
    fired.then(
      () => null,
      (error: unknown) => error,
    );

  it("a rate limit uses no attempt, stops this destination's fire and holds the next fires off", async () => {
    const jobs = [await seed(), await seed()];
    const indexnow = recordingDestination("indexnow", {
      batchSize: 1,
      answer: () => ({ outcome: "rate_limited", retryAfterMs: 3_600_000 }),
    });
    expect(await fire([indexnow.destination])).toEqual({
      tallies: { indexnow: { rate_limited: 1 } },
      thrown: {},
    });
    expect(indexnow.sends).toEqual([[updated(jobs[0] as string)]]);
    expect(await receiptsOf(t.db)).toMatchObject([
      { status: "pending", outcome: "rate_limited", attempts: 0 },
    ]);
    const [wait] = (
      await t.db.execute<{ seconds: number }>(sql`SELECT round(extract(epoch FROM
        next_attempt_at - statement_timestamp()))::int AS seconds FROM job_publication_deliveries`)
    ).rows;
    expect(wait?.seconds).toBeGreaterThan(3_590);
    expect(wait?.seconds).toBeLessThanOrEqual(3_600);
    // While that wait stands the destination is not called at all, for any job.
    const requests = web.requests.length;
    expect(await fire([indexnow.destination])).toEqual({ tallies: {}, thrown: {} });
    expect([indexnow.sends.length, web.requests.length]).toEqual([1, requests]);
  });

  it("a server error uses an attempt each fire, and the eighth gives up and fails the fire", async () => {
    const jobId = await seed();
    const indexnow = recordingDestination("indexnow", {
      answer: () => ({ outcome: "server_error" }),
    });
    expect(await fire([indexnow.destination])).toEqual({
      tallies: { indexnow: { server_error: 1 } },
      thrown: {},
    });
    expect(await receiptsOf(t.db, jobId)).toMatchObject([
      { status: "pending", outcome: "server_error", attempts: 1 },
    ]);
    // The seventh attempt's receipt, due now: the next fire is the eighth.
    await t.db.execute(
      sql`UPDATE job_publication_deliveries SET attempts = 7, next_attempt_at = statement_timestamp()`,
    );
    const error = await failing(fire([indexnow.destination]));
    expect(error).toBeInstanceOf(PublicationDeliveryAttentionError);
    expect((error as Error).message).toBe(
      "publication:deliver needs attention: indexnow failed=1 server_error=1",
    );
    expect(await receiptsOf(t.db, jobId)).toMatchObject([{ status: "failed", attempts: 8 }]);
    // Given up: it is no longer a candidate, and the next fire is quiet.
    expect(await fire([indexnow.destination])).toEqual({ tallies: {}, thrown: {} });
    expect(indexnow.sends).toHaveLength(2);
  });
});

describe("the destinations do not affect each other (AC14)", () => {
  const troubles: Record<string, Parameters<typeof recordingDestination>[1]> = {
    dark: { setup: () => ({ state: "dark", missing: "MW_GOOGLE_INDEXING_CREDENTIALS" }) },
    misconfigured: { setup: () => ({ state: "misconfigured" }) },
    unauthorized: { batchSize: 1, answer: () => ({ outcome: "unauthorized" }) },
    rate_limited: { batchSize: 1, answer: () => ({ outcome: "rate_limited" }) },
    throwing: {
      setup: () => {
        throw new TypeError("boom");
      },
    },
  };

  it.each(Object.keys(troubles))(
    "the other destination delivers everything while one is %s, in either order",
    async (trouble) => {
      const jobs = [await seed(), await seed(), await seed()];
      for (const order of ["troubled first", "troubled last"] as const) {
        await t.db.execute(sql`TRUNCATE job_publication_deliveries`);
        const troubled = recordingDestination("google_indexing", troubles[trouble]);
        const healthy = recordingDestination("indexnow");
        const pair = [troubled.destination, healthy.destination];
        await fire(order === "troubled first" ? pair : pair.reverse()).catch(() => undefined);
        expect(healthy.sends, order).toEqual([jobs.map(updated)]);
        expect(
          (await receiptsOf(t.db)).filter((row) => row.destination === "indexnow"),
          order,
        ).toMatchObject(jobs.map(() => ({ status: "accepted" })));
        // A destination told to stop made one call and no more.
        expect(troubled.sends.length, order).toBeLessThanOrEqual(1);
      }
    },
  );
});

describe("a fire that needs a human (AC15)", () => {
  const SECRETS = [
    "key-3f9c2a71d0",
    "-----BEGIN PRIVATE KEY-----",
    "ya29.token-8842",
    "jobs.example.com",
  ];

  it("fails only after every receipt is written, and neither the error nor the log carries a secret or a URL", async () => {
    const jobs = [await seed(), await seed()];
    const lines: string[] = [];
    const unauthorized = recordingDestination("indexnow", {
      batchSize: 1,
      answer: () => ({ outcome: "unauthorized" }),
    });
    const misconfigured = recordingDestination("google_indexing", {
      setup: () => {
        throw new Error(`cannot use ${SECRETS.join(" ")} for ${jobUrl(jobs[0] as string)}`);
      },
    });
    const error = await fire([unauthorized.destination, misconfigured.destination], {
      env: { ...OPEN_ENV, MW_INDEXNOW_KEY: SECRETS[0], MW_GOOGLE_INDEXING_CREDENTIALS: SECRETS[1] },
      log: (line) => lines.push(line),
    }).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(PublicationDeliveryAttentionError);
    const said = [String(error), (error as Error).message, (error as Error).stack ?? "", ...lines];
    expect(lines).toEqual([
      "publication:deliver indexnow unauthorized=1",
      "publication:deliver google_indexing error=1",
    ]);
    expect((error as Error).message).toBe(
      "publication:deliver needs attention: indexnow unauthorized=1; google_indexing error=1 (Error)",
    );
    for (const text of said) {
      for (const secret of [...SECRETS, ...jobs]) expect(text).not.toContain(secret);
    }
    expect((error as Error).cause).toBeUndefined();
    // Unauthorized: one call, the receipt waits with no attempt used, the next fire retries.
    expect(unauthorized.sends).toHaveLength(1);
    expect(await receiptsOf(t.db)).toMatchObject([
      {
        destination: "indexnow",
        status: "pending",
        outcome: "unauthorized",
        attempts: 0,
      },
    ]);
  });

  it("a fire with nothing to do succeeds and says nothing; a dark destination says nothing either", async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    expect(await fire([recordingDestination("indexnow").destination], { log })).toEqual({
      tallies: {},
      thrown: {},
    });
    await seed();
    const dark = recordingDestination("indexnow", {
      setup: () => ({ state: "dark", missing: "MW_INDEXNOW_KEY" }),
    });
    expect(await fire([dark.destination], { log })).toEqual({ tallies: {}, thrown: {} });
    expect(await fire([], { log })).toEqual({ tallies: {}, thrown: {} });
    expect([lines, web.requests, await receiptsOf(t.db)]).toEqual([[], [], []]);
  });
});
