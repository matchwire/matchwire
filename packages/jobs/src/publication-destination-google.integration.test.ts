import { createVerify, generateKeyPairSync } from "node:crypto";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runPublicationDeliver } from "./publication-deliver";
import {
  createGoogleIndexingDestination,
  GOOGLE_INDEXING_PUBLISH_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  pacificDayStart,
} from "./publication-destination-google";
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
 * Google's Indexing API as a destination: the credentials gate and the token
 * (AC22), the publish request and what each answer means (AC24), and the
 * day's allowance on Pacific time (AC25). JobPosting pages only (AC23) has
 * its own suite.
 */

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ACCOUNT = {
  type: "service_account",
  client_email: "job-indexing@example-project.iam.gserviceaccount.com",
  private_key: PEM,
  token_uri: GOOGLE_TOKEN_ENDPOINT,
};
const TOKEN = "ya29.access-token-for-tests";
const HOUR = 3_600_000;

let t: TestDb;
let org: string;
let web: ReturnType<typeof fakeWeb>;
let google: ReturnType<typeof createGoogleIndexingDestination>;
let now: number;

interface Wiring {
  credentials?: string;
  quota?: string;
  token?: () => Response;
  publish?: () => Response;
  log?: (line: string) => void;
}

function fire(wiring: Wiring = {}) {
  web.answer(
    GOOGLE_TOKEN_ENDPOINT,
    wiring.token ?? (() => Response.json({ access_token: TOKEN, expires_in: 3600 })),
  );
  web.answer(GOOGLE_INDEXING_PUBLISH_ENDPOINT, wiring.publish ?? (() => Response.json({})));
  return runPublicationDeliver(t.db, {
    env: {
      ...OPEN_ENV,
      MW_GOOGLE_INDEXING_CREDENTIALS: wiring.credentials ?? JSON.stringify(ACCOUNT),
      MW_GOOGLE_INDEXING_DAILY_QUOTA: wiring.quota,
    },
    fetch: web.fetch,
    random: () => 0.5,
    now: () => now,
    destinations: [google],
    ...(wiring.log && { log: wiring.log }),
  });
}

const posts = (url: string) => web.posts.filter((post) => post.url === url);
const published = () =>
  posts(GOOGLE_INDEXING_PUBLISH_ENDPOINT).map((post) => JSON.parse(post.body));
const failing = (fired: Promise<unknown>) =>
  fired.then(
    () => null,
    (error: unknown) => error as Error,
  );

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
  google = createGoogleIndexingDestination();
  now = Date.now();
});

describe("credentials and the token (AC22)", () => {
  it.each([[""], ["   "]])(
    "is dark without credentials (%j): no request, no receipt",
    async (value) => {
      await seedPublicJob(t.db, org);
      expect(await fire({ credentials: value })).toEqual({ tallies: {}, thrown: {} });
      expect([web.requests, await receiptsOf(t.db)]).toEqual([[], []]);
    },
  );

  it("is misconfigured with a token address that is not Google's: nothing is fetched and the fire fails", async () => {
    const credentials = JSON.stringify({
      ...ACCOUNT,
      token_uri: "https://tokens.attacker.example/token",
    });
    await seedPublicJob(t.db, org);
    web.answer("https://tokens.attacker.example/token", () => Response.json({}));
    const error = await failing(fire({ credentials }));
    expect(error?.message).toBe(
      "publication:deliver needs attention: google_indexing misconfigured=1",
    );
    expect([web.requests, await receiptsOf(t.db)]).toEqual([[], []]);
  });

  it("asks Google's token endpoint with a JWT the service account's key signed", async () => {
    await seedPublicJob(t.db, org);
    await fire();
    const [request] = posts(GOOGLE_TOKEN_ENDPOINT);
    expect(request?.headers).toEqual({ "content-type": "application/x-www-form-urlencoded" });
    const form = new URLSearchParams(request?.body);
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, claims, signature] = (form.get("assertion") ?? "").split(".") as string[];
    const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
    expect(decode(header as string)).toEqual({ alg: "RS256", typ: "JWT" });
    const issuedAt = Math.floor(now / 1000);
    expect(decode(claims as string)).toEqual({
      iss: ACCOUNT.client_email,
      scope: "https://www.googleapis.com/auth/indexing",
      aud: "https://oauth2.googleapis.com/token",
      iat: issuedAt,
      exp: issuedAt + 3600,
    });
    const verifier = createVerify("RSA-SHA256").update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, signature as string, "base64url")).toBe(true);
  });

  it("reuses the token until it is about to expire, then asks again", async () => {
    await seedPublicJob(t.db, org);
    await seedPublicJob(t.db, org);
    await fire();
    expect(posts(GOOGLE_TOKEN_ENDPOINT)).toHaveLength(1);
    expect(posts(GOOGLE_INDEXING_PUBLISH_ENDPOINT)).toHaveLength(2);
    now += HOUR - 2 * 60_000;
    await seedPublicJob(t.db, org);
    await fire();
    expect(posts(GOOGLE_TOKEN_ENDPOINT)).toHaveLength(1);
    now += 90_000;
    await seedPublicJob(t.db, org);
    await fire();
    expect(posts(GOOGLE_TOKEN_ENDPOINT)).toHaveLength(2);
    expect(posts(GOOGLE_INDEXING_PUBLISH_ENDPOINT)).toHaveLength(4);
  });

  it.each([
    [400, "unauthorized", "pending"],
    [401, "unauthorized", "pending"],
    [429, "rate_limited", "pending"],
    [503, "server_error", "pending"],
  ] as const)(
    "a token request answered %i settles the notice as %s and publishes nothing",
    async (status, outcome, state) => {
      await seedPublicJob(t.db, org);
      await seedPublicJob(t.db, org);
      const error = await failing(
        fire({ token: () => Response.json({ error: "invalid_grant" }, { status }) }),
      );
      expect(error === null).toBe(outcome !== "unauthorized");
      expect(posts(GOOGLE_INDEXING_PUBLISH_ENDPOINT)).toEqual([]);
      // A refused credential and a rate limit stop the destination at the first notice.
      const receipts = await receiptsOf(t.db);
      expect(receipts).toHaveLength(outcome === "server_error" ? 2 : 1);
      expect(receipts[0]).toMatchObject({ status: state, outcome });
    },
  );

  it("puts neither the key, the token nor the account in a log line, a receipt or an error", async () => {
    const jobId = await seedPublicJob(t.db, org);
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    await fire({ log });
    const error = await failing(
      (async () => {
        await seedPublicJob(t.db, org);
        await fire({ log, publish: () => Response.json({ error: TOKEN }, { status: 403 }) });
      })(),
    );
    expect(lines).toEqual([
      "publication:deliver google_indexing accepted=1",
      "publication:deliver google_indexing unauthorized=1",
    ]);
    const rows = await t.db.execute(
      sql`SELECT row_to_json(d)::text AS row FROM job_publication_deliveries d`,
    );
    const said = [
      ...lines,
      String(error),
      error?.stack ?? "",
      ...rows.rows.map((row) => String(row.row)),
    ];
    for (const text of said) {
      for (const secret of [TOKEN, PEM.slice(28, 60), ACCOUNT.client_email, jobUrl(jobId)]) {
        expect(text).not.toContain(secret);
      }
    }
    expect(rows.rows).toHaveLength(2);
  });
});

describe("the publish request and its answers (AC24)", () => {
  it("posts the URL and its type and nothing else, with the token as a bearer", async () => {
    const live = await seedPublicJob(t.db, org);
    const gone = await seedPublicJob(t.db, org);
    await changeJob(t.db, gone, "withdraw");
    await announce(t.db, org, gone);
    await fire();
    expect(published()).toEqual([
      { url: jobUrl(gone), type: "URL_DELETED" },
      { url: jobUrl(live), type: "URL_UPDATED" },
    ]);
    for (const post of posts(GOOGLE_INDEXING_PUBLISH_ENDPOINT)) {
      expect(post.url).toBe("https://indexing.googleapis.com/v3/urlNotifications:publish");
      expect(post.headers).toEqual({
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      });
    }
  });

  it.each([
    [200, "accepted", "accepted"],
    [429, "pending", "rate_limited"],
    [401, "pending", "unauthorized"],
    [403, "pending", "unauthorized"],
    [400, "failed", "rejected"],
    [404, "failed", "rejected"],
    [500, "pending", "server_error"],
    [503, "pending", "server_error"],
  ] as const)("records HTTP %i as %s / %s", async (status, state, outcome) => {
    const jobId = await seedPublicJob(t.db, org);
    await failing(fire({ publish: () => Response.json({}, { status }) }));
    expect(await receiptsOf(t.db, jobId)).toMatchObject([{ status: state, outcome }]);
  });

  it("asks for a new token after Google refuses the one it holds", async () => {
    await seedPublicJob(t.db, org);
    await failing(fire({ publish: () => Response.json({}, { status: 401 }) }));
    await fire();
    expect(posts(GOOGLE_TOKEN_ENDPOINT)).toHaveLength(2);
  });
});

describe("the day's allowance (AC25)", () => {
  it("holds updates back at four fifths of the allowance, still sends removals, and delivers the rest the next Pacific day", async () => {
    const gone = await seedPublicJob(t.db, org);
    await changeJob(t.db, gone, "close");
    await announce(t.db, org, gone);
    const live: string[] = [];
    for (let index = 0; index < 6; index += 1) live.push(await seedPublicJob(t.db, org));
    // An allowance of 5: at most 4 updates, and 5 notifications in all.
    await fire({ quota: "5" });
    expect(published()).toEqual([
      { url: jobUrl(gone), type: "URL_DELETED" },
      ...live.slice(0, 4).map((jobId) => ({ url: jobUrl(jobId), type: "URL_UPDATED" })),
    ]);
    // Held back: no receipt, no page request, and the job stays owed.
    expect(await receiptsOf(t.db, live[4])).toEqual([]);
    expect(web.requests).not.toContain(`GET ${jobUrl(live[4] as string)}`);
    // The allowance is spent for the day: a removal waits too, and nothing is posted.
    await changeJob(t.db, live[0] as string, "close");
    await announce(t.db, org, live[0] as string);
    const before = web.posts.length;
    expect(await fire({ quota: "5" })).toEqual({ tallies: {}, thrown: {} });
    expect(web.posts).toHaveLength(before);
    // A larger allowance the same day lets the removal through at once.
    await fire({ quota: "6" });
    expect(published().at(-1)).toEqual({ url: jobUrl(live[0] as string), type: "URL_DELETED" });
    // The next Pacific day the count starts again.
    now = pacificDayStart(new Date(now)).getTime() + 26 * HOUR;
    await fire({ quota: "5" });
    expect(published().slice(6)).toEqual(
      live.slice(4).map((jobId) => ({ url: jobUrl(jobId), type: "URL_UPDATED" })),
    );
  });
});
