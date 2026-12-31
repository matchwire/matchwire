import type { ChildProcess } from "node:child_process";
import {
  createTestDb,
  type TestDb,
  testDatabasePrefix,
  urlForDatabase,
  withAdmin,
} from "@matchwire/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureServerBundle,
  productionEnv,
  spawnProductionServer,
  waitForReady,
} from "./testing/production-server";

/**
 * What the REAL production server writes to stdout and stderr while it serves
 * requests whose path and query carry a secret-shaped value. The hosting
 * platform keeps both streams for days, so neither may hold the value: the
 * access log names the matched route, and an error from the auth library's
 * database calls is written without its query arguments.
 *
 * Two servers, so both outcomes are on the record: one against a migrated
 * database (the auth call runs and redirects), one against a database with no
 * tables at all (the auth call fails inside the database library, the shape
 * that used to print `params:` with the token).
 */

/** Marker values, one per position, nowhere else in the repository. */
const PATH_MARK = "probe-path-mark-7f3a9c";
const QUERY_MARK = "probe-query-mark-5d2e1b";
const MARKS = [PATH_MARK, QUERY_MARK];

const PROBES = [
  `/org/invite?token=${QUERY_MARK}`,
  `/reset-password?token=${QUERY_MARK}`,
  `/org/invite/${PATH_MARK}`,
  `/api/auth/reset-password/${PATH_MARK}?callbackURL=/reset-password&x=${QUERY_MARK}`,
  `/api/org-auth/reset-password/${PATH_MARK}?callbackURL=/org/reset-password&x=${QUERY_MARK}`,
  `/signin?x=${QUERY_MARK}`,
  `/api/auth/callback/google?code=${QUERY_MARK}&state=${QUERY_MARK}`,
  `/search/${PATH_MARK}.data`,
  `/nope/${PATH_MARK}?q=${QUERY_MARK}`,
];

interface ServerRun {
  child: ChildProcess;
  baseUrl: string;
  stdout: string;
  stderr: string;
  exited: Promise<void>;
}

function capture(child: ChildProcess, run: ServerRun): void {
  child.stdout?.on("data", (chunk: Buffer) => {
    run.stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    run.stderr += String(chunk);
  });
}

async function startServer(databaseUrl: string): Promise<ServerRun> {
  const child = spawnProductionServer(productionEnv(databaseUrl));
  const run: ServerRun = {
    child,
    baseUrl: "",
    stdout: "",
    stderr: "",
    exited: new Promise((resolveExit) => child.once("exit", () => resolveExit())),
  };
  capture(child, run);
  run.baseUrl = await waitForReady(child, 60_000);
  return run;
}

async function stopServer(run: ServerRun): Promise<void> {
  if (run.child.exitCode === null) run.child.kill("SIGTERM");
  await run.exited;
}

async function probe(run: ServerRun): Promise<Map<string, number>> {
  const statuses = new Map<string, number>();
  for (const path of PROBES) {
    const response = await fetch(`${run.baseUrl}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    await response.arrayBuffer();
    statuses.set(path, response.status);
  }
  return statuses;
}

let migrated: TestDb;
let emptyDatabase: string;
let withTables: ServerRun;
let withoutTables: ServerRun;
let statusesWithTables: Map<string, number>;
let statusesWithoutTables: Map<string, number>;

beforeAll(async () => {
  ensureServerBundle();
  migrated = await createTestDb();
  // A database with no tables, under this checkout's test namespace so the
  // harness's sweep reclaims it after a crash.
  emptyDatabase = `${testDatabasePrefix()}accesslog_${process.pid}`;
  await withAdmin(async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${emptyDatabase} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${emptyDatabase}`);
  });
  withTables = await startServer(migrated.url);
  withoutTables = await startServer(urlForDatabase(emptyDatabase));
  statusesWithTables = await probe(withTables);
  statusesWithoutTables = await probe(withoutTables);
  // Both streams are judged whole, after the process has exited: nothing is
  // written after that.
  await stopServer(withTables);
  await stopServer(withoutTables);
}, 300_000);

afterAll(async () => {
  if (withTables !== undefined) await stopServer(withTables);
  if (withoutTables !== undefined) await stopServer(withoutTables);
  await withAdmin((admin) => admin.query(`DROP DATABASE IF EXISTS ${emptyDatabase} WITH (FORCE)`));
  await migrated?.drop();
});

function accessLines(stdout: string): string[] {
  return stdout
    .split("\n")
    .filter((line) => /^[A-Z]+ \S+ (\d{3}|-) \S+ - \d+\.\d{3} ms$/.test(line));
}

/**
 * The lines of the readiness wait, which no probe sends: `GET /`. The wait
 * gives each attempt two seconds and asks again, and the server still logs an
 * attempt that the wait gave up on: with its status when it answered late,
 * with `-` when the connection closed first. So a slow start leaves more than
 * one of them, and their number says nothing about the server's output.
 */
const isReadinessLine = (line: string) => /^GET \/ (200|-) /.test(line);

describe("the production server's own output", () => {
  it("drove every probe: the requests were answered, not refused", () => {
    for (const statuses of [statusesWithTables, statusesWithoutTables]) {
      expect([...statuses.keys()]).toEqual(PROBES);
      for (const status of statuses.values()) expect(status).toBeGreaterThanOrEqual(200);
    }
  });

  it("writes no path value and no query value to stdout or stderr, on either server", () => {
    for (const run of [withTables, withoutTables]) {
      for (const mark of MARKS) {
        expect(run.stdout).not.toContain(mark);
        expect(run.stderr).not.toContain(mark);
      }
    }
  });

  it("still writes the failing statement and its cause to stderr — folded, not silenced", () => {
    // The server without tables: the auth library's lookup failed inside the
    // database library, the shape that used to print `params:` with the token.
    expect(withoutTables.stderr).toMatch(/^DrizzleQueryError: Failed query: /m);
    expect(withoutTables.stderr).toMatch(/caused by: .*relation .* does not exist/);
    expect(withoutTables.stderr).not.toContain("params:");
    // The lower router layer's own print, which carried the whole error.
    expect(withoutTables.stderr).not.toContain("# SERVER_ERROR");
    expect(withTables.stderr).not.toContain("# SERVER_ERROR");
  });

  it("writes one access-log line per probe, naming the route, the status and the time", () => {
    for (const run of [withTables, withoutTables]) {
      const lines = accessLines(run.stdout);
      // One line for each probe, after the readiness wait's `GET /`.
      expect(isReadinessLine(lines[0] ?? "")).toBe(true);
      // The wait returns on an answer, so one readiness line carries its status.
      expect(lines.some((line) => /^GET \/ 200 /.test(line))).toBe(true);
      expect(lines.filter((line) => !isReadinessLine(line))).toHaveLength(PROBES.length);
      for (const line of lines) expect(line).toMatch(/ - \d+\.\d{3} ms$/);
    }
    const tables = accessLines(withTables.stdout).join("\n");
    expect(tables).toMatch(/^GET \/org\/invite \d{3} /m);
    expect(tables).toMatch(/^GET \/reset-password \d{3} /m);
    expect(tables).toMatch(/^GET \/api\/auth\/\* 302 /m);
    expect(tables).toMatch(/^GET \/api\/org-auth\/\* \d{3} /m);
    expect(tables).toMatch(/^GET \/signin 200 /m);
    expect(tables).toMatch(/^GET \/search\/:jobId\.data \d{3} /m);
    // Two probes no route answers: the retired invitation path and `/nope/`.
    expect(tables.match(/^GET \/\* 404 /gm)).toHaveLength(2);
    const empty = accessLines(withoutTables.stdout).join("\n");
    expect(empty).toMatch(/^GET \/api\/auth\/\* 500 /m);
    expect(empty.match(/^GET \/\* 404 /gm)).toHaveLength(2);
  });

  it("writes one startup line with the listen URL and nothing of a request", () => {
    for (const run of [withTables, withoutTables]) {
      expect(run.stdout).toMatch(/^\[web\] listening on http:\/\/127\.0\.0\.1:\d+$/m);
    }
  });

  it("answers a static file without an access-log line", async () => {
    // A third server for the static probe: the two above have exited so
    // their streams could be judged whole.
    const run = await startServer(migrated.url);
    try {
      const response = await fetch(`${run.baseUrl}/favicon.ico?${QUERY_MARK}`, {
        signal: AbortSignal.timeout(15_000),
      });
      await response.arrayBuffer();
      expect(response.status).toBe(200);
    } finally {
      await stopServer(run);
    }
    // Only the readiness wait's `GET /` is on the record; the file wrote no line.
    const lines = accessLines(run.stdout);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((line) => !isReadinessLine(line))).toEqual([]);
    expect(run.stdout).not.toContain(QUERY_MARK);
  });
});
