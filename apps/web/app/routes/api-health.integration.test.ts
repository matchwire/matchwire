import { closeDb } from "@matchwire/db";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { loadEdition } from "@matchwire/edition";
import { resetEditionState } from "@matchwire/edition/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loader } from "./api-health";

/**
 * With a real database (ADR-0056), `/api/health` returns a fixed success shape
 * for a reachable database and a detail-free 503 shape for failures; both
 * carry the deployed commit and the booted edition.
 */

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
/** The EE-shaped boot fixture edition.server.test.ts loads through the real loader. */
const EE_FIXTURE_URL = new URL("../testing/edition-register-fixture.mjs", import.meta.url).href;
beforeAll(() => {
  vi.stubEnv("MW_DEPLOYED_COMMIT", undefined);
  vi.stubEnv("RAILWAY_GIT_COMMIT_SHA", undefined);
});
afterEach(async () => {
  // Each case rewires DATABASE_URL; drop the cached pool between cases.
  await closeDb();
  vi.stubEnv("RAILWAY_GIT_COMMIT_SHA", undefined);
});
afterAll(() => {
  vi.unstubAllEnvs();
});

async function probe(url: string | undefined) {
  if (url === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = url;
  await closeDb();
  return await loader();
}

describe("GET /api/health", () => {
  it("answers 200 with status ok when the DB is reachable", async () => {
    const response = await probe(t.url);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", commit: null, edition: "community" });
  });

  it("names the deployed commit whether or not the DB is reachable", async () => {
    vi.stubEnv("RAILWAY_GIT_COMMIT_SHA", COMMIT);
    const reachable = await probe(t.url);
    expect(reachable.status).toBe(200);
    expect(await reachable.json()).toEqual({ status: "ok", commit: COMMIT, edition: "community" });
    const unreachable = await probe(undefined);
    expect(unreachable.status).toBe(503);
    expect(await unreachable.json()).toEqual({
      status: "error",
      commit: COMMIT,
      edition: "community",
    });
  });

  it("answers a detail-free 503 when the DB query fails", async () => {
    // Same server, nonexistent database — the query fails fast and
    // deterministically ("database ... does not exist").
    const broken = new URL(t.url);
    broken.pathname = "/test_no_such_database";
    const response = await probe(broken.toString());
    expect(response.status).toBe(503);
    // The body is EXACTLY the fixed shape — no message, stack, or
    // connection string (which would leak credentials).
    expect(await response.json()).toEqual({ status: "error", commit: null, edition: "community" });
  });

  it("answers 503 when DATABASE_URL is unset", async () => {
    const response = await probe(undefined);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "error", commit: null, edition: "community" });
  });

  it("names the edition the process booted as — ee once an EE module registered", async () => {
    // The setup file booted community; reboot as EE through the real loader
    // the way the server does, then put the lane's decided state back.
    resetEditionState();
    await loadEdition({ env: { MW_EE_MODULE: EE_FIXTURE_URL } });
    try {
      const response = await probe(t.url);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok", commit: null, edition: "ee" });
    } finally {
      resetEditionState();
      await loadEdition({ env: {} });
    }
  });
});
