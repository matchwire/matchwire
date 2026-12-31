import { generateKeyPairSync } from "node:crypto";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runPublicationDeliver } from "../publication-deliver";
import { GOOGLE_TOKEN_ENDPOINT } from "../publication-destination-google";
import {
  fakeWeb,
  OPEN_ENV,
  receiptsOf,
  recordingDestination,
  seedOrganization,
  seedPublicJob,
} from "../testing/publication-delivery-world";
import { runPublicationDeliveriesCommand } from "./publication-deliveries";

/**
 * The operator's script (AC21): `status` says, per destination, whether it
 * would send from this environment and why not, the receipts by status, what
 * is owed and what was given up on; `requeue` returns given-up receipts to
 * waiting. Neither prints a configured value.
 */

const KEY = "indexnow-key-for-tests-0001";
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const CREDENTIALS = JSON.stringify({
  type: "service_account",
  client_email: "job-indexing@example-project.iam.gserviceaccount.com",
  private_key: PEM,
  token_uri: GOOGLE_TOKEN_ENDPOINT,
});
const CONFIGURED = {
  ...OPEN_ENV,
  MW_INDEXNOW_KEY: KEY,
  MW_GOOGLE_INDEXING_CREDENTIALS: CREDENTIALS,
};

let t: TestDb;
let org: string;

const status = (env: Record<string, string | undefined>) =>
  runPublicationDeliveriesCommand(t.db, env, { verb: "status" });
const gates = async (env: Record<string, string | undefined>) =>
  (await status(env)).filter((line) => !line.startsWith(" "));

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  org = await seedOrganization(t.db);
});

describe("publication-deliveries status (AC21)", () => {
  it("names each destination's gate by the one thing that is missing", async () => {
    expect(await gates(CONFIGURED)).toEqual(["indexnow: ready", "google_indexing: ready"]);
    expect(await gates(OPEN_ENV)).toEqual([
      "indexnow: dark (missing: MW_INDEXNOW_KEY)",
      "google_indexing: dark (missing: MW_GOOGLE_INDEXING_CREDENTIALS)",
    ]);
    expect(
      await gates({
        ...CONFIGURED,
        MW_INDEXNOW_KEY: "short",
        MW_GOOGLE_INDEXING_CREDENTIALS: "{}",
      }),
    ).toEqual(["indexnow: misconfigured", "google_indexing: misconfigured"]);
    expect(await gates({ ...CONFIGURED, MW_PUBLIC_WEB_URL: undefined })).toEqual([
      "indexnow: dark (missing: MW_PUBLIC_WEB_URL)",
      "google_indexing: dark (missing: MW_PUBLIC_WEB_URL)",
    ]);
    expect(await gates({ ...CONFIGURED, NODE_ENV: "development" })).toEqual([
      "indexnow: dark (missing: production deployment)",
      "google_indexing: dark (missing: production deployment)",
    ]);
  });

  it("prints the receipts, what is owed and what was given up on, and requeue brings those back", async () => {
    const [accepted, rejected] = [
      await seedPublicJob(t.db, org),
      await seedPublicJob(t.db, org),
      await seedPublicJob(t.db, org),
    ];
    const web = fakeWeb(t.db);
    const indexnow = recordingDestination("indexnow", {
      batchSize: 1,
      answer: ([notice]) =>
        notice?.url.endsWith(rejected) ? { outcome: "rejected" } : { outcome: "accepted" },
    });
    await runPublicationDeliver(t.db, {
      env: OPEN_ENV,
      fetch: web.fetch,
      destinations: [indexnow.destination],
      maxCandidates: 2,
    }).catch(() => undefined);
    await t.db.execute(sql`UPDATE job_publication_deliveries SET created_at =
      created_at - interval '3 hours 5 minutes' WHERE status = 'failed'`);

    const lines = await status(CONFIGURED);
    expect(lines).toEqual([
      "indexnow: ready",
      "  receipts: pending=0 accepted=1 unneeded=0 superseded=0 failed=1",
      "  owed now: 1",
      "  oldest waiting: none",
      `  gave up: job=${rejected} version=1 outcome=rejected attempts=1`,
      "google_indexing: ready",
      "  receipts: pending=0 accepted=0 unneeded=0 superseded=0 failed=0",
      "  owed now: 3",
      "  oldest waiting: none",
    ]);
    for (const line of lines) {
      for (const value of [KEY, PEM.slice(28, 60), "example-project", "jobs.example.com"]) {
        expect(line).not.toContain(value);
      }
    }

    const requeue = (destination: "indexnow" | "google_indexing", jobId?: string) =>
      runPublicationDeliveriesCommand(t.db, CONFIGURED, { verb: "requeue", destination, jobId });
    expect(await requeue("google_indexing")).toEqual([
      "google_indexing: 0 receipt(s) returned to waiting",
    ]);
    expect(await requeue("indexnow", accepted)).toEqual([
      "indexnow: 0 receipt(s) returned to waiting",
    ]);
    expect(await requeue("indexnow", rejected)).toEqual([
      "indexnow: 1 receipt(s) returned to waiting",
    ]);
    expect(await receiptsOf(t.db, rejected)).toMatchObject([{ status: "pending", attempts: 0 }]);
    expect((await status(CONFIGURED)).slice(1, 4)).toEqual([
      "  receipts: pending=1 accepted=1 unneeded=0 superseded=0 failed=0",
      "  owed now: 2",
      "  oldest waiting: 0d 3h 5m",
    ]);
  });
});
