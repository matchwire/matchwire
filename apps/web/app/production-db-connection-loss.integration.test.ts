import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureServerBundle,
  productionEnv,
  spawnProductionServer,
  waitForReady,
} from "./testing/production-server";

/**
 * The built production server, started as the image starts it, when Postgres
 * cuts the connections it holds: it keeps running, says so in one line per
 * connection, and answers the same request again.
 *
 * The cut is every backend of this file's database but the cutting one —
 * never the cluster, which other lanes share. The child names its connections
 * (`application_name`), so the test can tell them from the harness's own.
 */

const CHILD = `mw-web-${randomBytes(6).toString("hex")}`;

let t: TestDb;
let child: ChildProcess | undefined;
let baseUrl: string;
let stderr = "";

beforeAll(async () => {
  ensureServerBundle();
  t = await createTestDb();
  const url = new URL(t.url);
  url.searchParams.set("application_name", CHILD);
  child = spawnProductionServer(productionEnv(url.toString()));
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += String(chunk);
  });
  baseUrl = await waitForReady(child, 60_000);
}, 300_000);

afterAll(async () => {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((resolvePromise) => child?.once("exit", resolvePromise));
    child.kill("SIGTERM");
    await gone;
  }
  await t?.drop();
});

/** The health route: it reads the database and answers what it found. */
async function health(): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(10_000) });
  return { status: response.status, body: await response.json() };
}

async function childBackends(): Promise<number> {
  const { rows } = await t.pool.query<{ held: number }>(
    `SELECT count(*)::int AS held FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = $1`,
    [CHILD],
  );
  return rows[0]?.held ?? 0;
}

const lostLines = () => stderr.split("\n").filter((line) => line.includes("connection lost"));

describe("the production server when Postgres cuts its connections", () => {
  it("keeps running, writes one line per cut connection, and answers the same request again", async () => {
    const before = await health();
    expect(before).toMatchObject({ status: 200, body: { status: "ok" } });

    // The precondition: the answered request left a connection waiting in
    // the child's pool. Without one the cut below would cut nothing of it.
    const held = await childBackends();
    expect(held).toBeGreaterThanOrEqual(1);
    expect(stderr).toBe("");

    await t.pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()`,
    );

    const deadline = Date.now() + 10_000;
    while (lostLines().length < held && child?.exitCode === null && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    // Long enough for the socket's end to follow the server's notice, which
    // is when a process with nobody listening ends.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));

    expect(child?.exitCode, `the server ended — stderr:\n${stderr}`).toBeNull();
    expect(child?.signalCode).toBeNull();
    expect(stderr).not.toContain("Unhandled 'error' event");
    // One line per connection the child held, each the whole of its line,
    // and nothing else on stderr.
    expect(stderr).toMatch(new RegExp(`^(\\[db\\] connection lost \\(\\w+\\)\\n){${held}}$`));

    expect(await health()).toEqual(before);
    expect(await childBackends()).toBeGreaterThanOrEqual(1);
  });
});
