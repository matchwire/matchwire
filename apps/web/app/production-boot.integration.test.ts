import type { ChildProcess } from "node:child_process";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureServerBundle,
  productionEnv,
  spawnProductionServer,
  waitForReady,
} from "./testing/production-server";

/**
 * The built production server with `DATABASE_URL` configured must serve the
 * anonymous home, sign-in, and health routes. This exercises the same artifact
 * and web-to-database path as deployment smoke probes.
 */

let t: TestDb;
let child: ChildProcess | undefined;
let baseUrl: string;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

beforeAll(async () => {
  ensureServerBundle();
  t = await createTestDb();
  child = spawnProductionServer({ ...productionEnv(t.url), MW_DEPLOYED_COMMIT: COMMIT });
  baseUrl = await waitForReady(child, 60_000);
}, 300_000);

afterAll(async () => {
  if (child !== undefined && child.exitCode === null) {
    const gone = new Promise((resolvePromise) => child?.once("exit", resolvePromise));
    child.kill("SIGTERM");
    await gone;
  }
  await t?.drop();
});

describe("production boot with DATABASE_URL", () => {
  for (const path of ["/", "/signin", "/api/health"]) {
    it(`serves anonymous GET ${path} with 200`, async () => {
      const response = await fetch(`${baseUrl}${path}`, {
        signal: AbortSignal.timeout(10_000),
      });
      expect(response.status).toBe(200);
    });
  }

  it("reports {status:'ok'} on /api/health — the web→DB path really ran", async () => {
    const response = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(10_000),
    });
    // The commit is the one the process started with; the answer stays out
    // of caches and indexes like every private response.
    expect(await response.json()).toEqual({ status: "ok", commit: COMMIT, edition: "community" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
  });
});
