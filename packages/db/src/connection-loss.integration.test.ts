import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { escapeIdentifier, escapeLiteral } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "./client";
import { createTestDb, type TestDb, withAdmin } from "./testing/harness";

/**
 * What a process that reads through `getDb()` does when Postgres cuts a
 * connection of its pool. The cut is `pg_terminate_backend`, from the
 * harness's own connection, of the backends one role holds on this file's
 * database — never the cluster, which other lanes share.
 *
 * `getDb()` connects as a role this file creates, so that the connection
 * string carries a password this file chose: the marker no output may hold.
 */

const suffix = randomBytes(6).toString("hex");
const ROLE = `mw_test_connection_loss_${suffix}`;
const PASSWORD_MARKER = `passwordmarker${suffix}`;
const PARAMETER_MARKER = `parametermarker${suffix}`;
const LINE = /^\[db\] connection lost \(\w+\)$/;
const SETTLE_MS = 300;

let t: TestDb;
let previousUrl: string | undefined;
let output: string[];
let unhandled: unknown[];
const onUnhandled = (error: unknown) => {
  unhandled.push(error);
};

beforeAll(async () => {
  t = await createTestDb();
  await t.pool.query(
    `CREATE ROLE ${escapeIdentifier(ROLE)} LOGIN PASSWORD ${escapeLiteral(PASSWORD_MARKER)}`,
  );
  const url = new URL(t.url);
  url.username = ROLE;
  url.password = PASSWORD_MARKER;
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.toString();
});

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
  // After the database, so the role is gone last.
  await withAdmin((admin) => admin.query(`DROP ROLE IF EXISTS ${escapeIdentifier(ROLE)}`));
});

beforeEach(() => {
  output = [];
  unhandled = [];
  const capture = (...parts: unknown[]) => {
    output.push(parts.map((part) => (typeof part === "string" ? part : inspect(part))).join(" "));
  };
  for (const method of ["error", "warn", "log", "info", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation(capture);
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
      capture(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString());
      return true;
    });
  }
  process.on("uncaughtException", onUnhandled);
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  process.off("uncaughtException", onUnhandled);
  process.off("unhandledRejection", onUnhandled);
  vi.restoreAllMocks();
  await closeDb();
});

interface Backend {
  pid: number;
  state: string;
  query: string;
}

/** The backends the role holds on this file's database. */
async function backends(): Promise<Backend[]> {
  const { rows } = await t.pool.query<Backend>(
    `SELECT pid, state, query FROM pg_stat_activity
      WHERE datname = current_database() AND usename = $1 AND pid <> pg_backend_pid()`,
    [ROLE],
  );
  return rows;
}

async function until(what: string, met: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await met()) return;
    await sleep(20);
  }
  throw new Error(
    `${what} — unhandled: ${inspect(unhandled.map(String))}, output:\n${output.join("\n")}`,
  );
}

/**
 * Cut the one backend the pool holds, once it is in `state`, and return when
 * the server no longer lists it. The precondition is asserted, so no case
 * passes over a pool that held nothing.
 */
async function cutTheOneBackend(state: string, running?: string): Promise<void> {
  let held: Backend[] = [];
  await until(`the pool's connection never reached "${state}"`, async () => {
    held = await backends();
    return (
      held.length === 1 &&
      held[0]?.state === state &&
      (running === undefined || held[0].query.includes(running))
    );
  });
  expect(held).toHaveLength(1);
  const { rows } = await t.pool.query<{ cut: boolean }>(
    `SELECT pg_terminate_backend(pid) AS cut FROM pg_stat_activity
      WHERE datname = current_database() AND usename = $1 AND pid <> pg_backend_pid()`,
    [ROLE],
  );
  expect(rows).toEqual([{ cut: true }]);
  await until(
    "the cut connection never left the server",
    async () => (await backends()).length === 0,
  );
}

/**
 * Wait for the line, then long enough for the socket's end to follow the
 * server's notice: a cut connection raises `error` more than once.
 */
async function lineWritten(): Promise<void> {
  await until("the lost connection wrote no line", () => lines().length > 0);
  await sleep(SETTLE_MS);
}

const lines = () => output.filter((entry) => entry.includes("connection lost"));

/** One line for the one cut connection, and neither marker anywhere. */
function expectOneLineAndNoMarker(): void {
  expect(lines()).toHaveLength(1);
  expect(lines()[0]).toMatch(LINE);
  // Nothing else was written at all: the line is the whole of the output.
  expect(output).toEqual(lines());
  const everything = output.join("\n");
  expect(everything).not.toContain(PASSWORD_MARKER);
  expect(everything).not.toContain(PARAMETER_MARKER);
}

async function expectNextQuerySucceeds(): Promise<void> {
  const { rows } = await getDb().execute(sql`select 1 as one`);
  expect(rows).toEqual([{ one: 1 }]);
}

/** The outcome of work that must fail: the error it was rejected with. */
function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error("the work on the cut connection resolved");
    },
    (error: unknown) => error,
  );
}

async function cutBetweenTwoStatements(): Promise<void> {
  let resume: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const failed = rejection(
    getDb().transaction(async (tx) => {
      await tx.execute(sql`select ${PARAMETER_MARKER}::text`);
      // Awaiting something that is not the database when the cut lands.
      await gate;
      await tx.execute(sql`select 1`);
    }),
  );
  try {
    await cutTheOneBackend("idle in transaction");
    await lineWritten();
    expect(unhandled).toEqual([]);
  } finally {
    resume();
  }
  expect(await failed).toBeInstanceOf(Error);
  expect(unhandled).toEqual([]);
  await expectNextQuerySucceeds();
  expectOneLineAndNoMarker();
}

describe("the getDb() pool when Postgres cuts its connection", () => {
  it("a connection waiting in the pool: nothing is unhandled, one line, and the next query succeeds", async () => {
    await getDb().execute(sql`select ${PARAMETER_MARKER}::text`);

    await cutTheOneBackend("idle");
    await lineWritten();

    expect(unhandled).toEqual([]);
    await expectNextQuerySucceeds();
    expectOneLineAndNoMarker();
  });

  it("one statement in flight outside a transaction: it is rejected with the server's own error, nothing is unhandled, no line, and the next query succeeds", async () => {
    const failed = rejection(getDb().execute(sql`select pg_sleep(30), ${PARAMETER_MARKER}::text`));

    await cutTheOneBackend("active", "pg_sleep");

    // The statement's caller is the one that hears of this cut: the library
    // hands it the server's notice and closes the connection itself, so the
    // connection raises no `error` and there is nothing for a line to add.
    expect(await failed).toMatchObject({ cause: { code: "57P01" } });
    await sleep(SETTLE_MS);
    expect(unhandled).toEqual([]);
    await expectNextQuerySucceeds();
    expect(output).toEqual([]);
  });

  it("a transaction with a statement in flight: it is rejected, nothing is unhandled, one line, and the next query succeeds", async () => {
    const failed = rejection(
      getDb().transaction(async (tx) => {
        await tx.execute(sql`select pg_sleep(30), ${PARAMETER_MARKER}::text`);
      }),
    );

    await cutTheOneBackend("active", "pg_sleep");

    expect(await failed).toBeInstanceOf(Error);
    await lineWritten();
    expect(unhandled).toEqual([]);
    await expectNextQuerySucceeds();
    expectOneLineAndNoMarker();
  });

  it("a transaction between two statements: it is rejected at its next statement, nothing is unhandled, one line, and the next query succeeds", async () => {
    await cutBetweenTwoStatements();
  });

  it("a pool rebuilt after closeDb(): the transaction cut between two statements is rejected the same way", async () => {
    await getDb().execute(sql`select 1`);
    await closeDb();
    await until(
      "the closed pool's connection never left",
      async () => (await backends()).length === 0,
    );

    await cutBetweenTwoStatements();
  });
});
