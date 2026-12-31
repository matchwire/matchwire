import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, readFile, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { test, mock } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { qualityDatabaseUrl } from "../../backend/src/testing/quality-process.ts";
import { newUiRecord, type UiRecord } from "../helpers/quality-ui-record.ts";
import { uiGoldenCases, uiPurpose } from "@matchwire/evals/quality-ui-golden";
import pg from "pg";

const nodes = (raw: unknown): { name: string; role: string; target?: string }[] => {
  const node = z
    .object({
      name: z.string(),
      role: z.string(),
      target: z.string().optional(),
      children: z.array(z.unknown()),
    })
    .parse(raw);
  return [node, ...node.children.flatMap(nodes)];
};
test("real signin, all UI operations and one own reply replay in a new world; a lost response never resends", {
  timeout: 480000,
}, async () => {
  process.env.DATABASE_URL = qualityDatabaseUrl(process.env.DATABASE_URL ?? "").toString();
  const { buildTemplateDatabase, dropTestDatabases } = await import("@matchwire/db/testing");
  const { openUiSession } = await import("../helpers/quality-ui-session.ts");
  const { uiRecording, replayUiOperations, judgeUiMessage, UiContractViolation } = await import(
    "../helpers/quality-ui-runtime.ts"
  );
  const temporary = await mkdtemp(join(tmpdir(), "quality-ui-test-"));
  process.env.MW_TEST_DB_KEY = `ui${createHash("sha256").update(temporary).digest("hex").slice(0, 12)}`;
  console.log(
    JSON.stringify({ phase: "owned", temporary, databaseKey: process.env.MW_TEST_DB_KEY }),
  );
  let seat: Awaited<ReturnType<typeof openUiSession>> | undefined;
  const started = performance.now();
  let stage = "setup",
    lastOperation = "",
    observedPath = "";
  let lastReplayObservation: UiRecord["operations"][number]["observation"] = null;
  const progress = () =>
    console.log(
      JSON.stringify({
        stage,
        lastOperation,
        observedPath,
        boundary: seat?.boundary.phase(),
        elapsedMs: Math.floor(performance.now() - started),
      }),
    );
  const closeSeat = async () => {
    const current = seat;
    seat = undefined;
    if (current) assert.equal(await current.close(), true);
  };
  try {
    await buildTemplateDatabase();
    const options = {
      seed: 1,
      sourceSha: "a".repeat(40),
      executionSha: "a".repeat(40),
      temporary,
      deadline: Date.now() + 450000,
      signal: new AbortController().signal,
    };
    let calls = 0;
    let activeRecord: UiRecord | undefined;
    seat = await openUiSession({
      ...options,
      beforeCall: (kind) => {
        calls++;
        if (activeRecord)
          activeRecord.consumption[kind === "actor" ? "actorCalls" : "locatorCalls"]++;
      },
    });
    const identity = seat.identity;
    const record = newUiRecord({
      trialId: randomUUID(),
      sourceSha: options.sourceSha,
      executionSha: options.executionSha,
      fixture: {
        version: seat.metadata.fixtureVersion,
        variant: "chat",
        seed: 1,
        clock: seat.metadata.clock,
      },
      purpose: uiPurpose,
    });
    activeRecord = record;
    const store = join(temporary, "store");
    await mkdir(store);
    const recorder = uiRecording(record, store, seat.secrets),
      session = seat;
    const perform = (tool: string, args = {}) => {
      lastOperation = tool;
      return recorder.perform(session, tool, args);
    };
    stage = "record";
    const snapshot = async () => {
      const view = z
        .object({ path: z.string(), screen: z.array(z.unknown()) })
        .parse(await perform("browser_snapshot"));
      observedPath = view.path;
      return view.screen.flatMap(nodes);
    };
    const target = (view: ReturnType<typeof nodes>, role: string, name: string) => {
      const matches = view.filter((node) => node.role === role && node.name.startsWith(name));
      assert.equal(
        matches.length,
        1,
        JSON.stringify({
          path: observedPath,
          targets: view.filter((n) => n.name).map((n) => [n.role, n.name]),
        }),
      );
      const selected = matches[0]?.target;
      assert.ok(selected);
      return selected;
    };
    await perform("browser_navigate", { url: "/" });
    await perform("browser_click", {
      target: target(await snapshot(), "link", "Quality E1 Quality A"),
    });
    await perform("browser_wait_for", { time: 1 });
    await snapshot();
    assert.equal(observedPath, "/engagements/{job}");
    await perform("browser_click", {
      target: target(await snapshot(), "link", "View the posting"),
    });
    await perform("browser_wait_for", { time: 1 });
    await snapshot();
    assert.equal(observedPath, "/search/{job}?from=eng&e={job}");
    await perform("browser_navigate_back");
    await perform("browser_wait_for", { time: 1 });
    await snapshot();
    await perform("browser_navigate_back");
    await perform("browser_wait_for", { time: 1 });
    await perform("browser_click", {
      target: target(await snapshot(), "link", "Quality E1 Quality A"),
    });
    await perform("browser_wait_for", { time: 1 });
    await perform("browser_click", {
      target: target(await snapshot(), "link", "View the exchange"),
    });
    await perform("browser_wait_for", { time: 1 });
    const body = `  I can attend two office days.\nMy reference is ${randomUUID()}.  `;
    await perform("browser_type", {
      target: target(await snapshot(), "textbox", "Reply"),
      text: body,
    });
    await perform("browser_press_key", { key: "End" });
    await perform("browser_wait_for", { time: 1 });
    await perform("browser_click", { target: target(await snapshot(), "button", "Send reply") });
    await perform("browser_wait_for", { time: 1 });
    await snapshot();
    assert.equal(await judgeUiMessage(seat, record, recorder.checkpoint), "passed");
    assert.equal(record.capture?.body, body.trim());
    assert.equal(calls, record.operations.length + 6);
    progress();
    await closeSeat();
    record.cleanup = "passed";
    record.termination = "completed";
    recorder.checkpoint();
    const original = JSON.stringify(record);
    {
      // The reading of this record is the reconciliation's row for the UI's own purpose.
      const { readEvidence } = await import("../../backend/src/testing/quality-admission.ts");
      const { sceneCoverage } = await import("../../backend/src/testing/quality-scene-coverage.ts");
      const { reconciledReading } = await import(
        "../../backend/src/testing/quality-scene-reconciliation.ts"
      );
      const reading = sceneCoverage(readEvidence(JSON.parse(original)));
      assert.deepEqual(reading, reconciledReading("chat", "chat"));
    }
    const replayDirectory = join(temporary, "replay");
    await mkdir(replayDirectory);
    let replayCalls = 0;
    stage = "replay-setup";
    seat = await openUiSession({
      ...options,
      temporary: replayDirectory,
      beforeCall: () => {
        replayCalls++;
      },
    });
    assert.notEqual(seat.identity.person, identity.person);
    assert.notEqual(seat.identity.thread, identity.thread);
    assert.notEqual(seat.identity.database, identity.database);
    stage = "replay";
    const replay = await replayUiOperations(record, seat);
    progress();
    assert.equal(replay.replayedOperations, record.operations.length);
    assert.equal(replayCalls, record.operations.length);
    assert.equal(JSON.stringify(record), original);
    const unknown = structuredClone(record),
      last = unknown.operations.at(-1);
    assert.ok(last);
    last.state = "sent";
    last.replayable = false;
    last.observation = null;
    unknown.capture = null;
    unknown.termination = "incomplete";
    await assert.rejects(replayUiOperations(unknown, seat));
    assert.equal(replayCalls, record.operations.length);
    const oraclePool = new pg.Pool({ connectionString: seat.identity.database });
    let observation = 0;
    const observedSeat = {
      ...seat,
      boundary: {
        ...seat.boundary,
        execute: async () => {
          const value = replay.observations[observation++];
          assert.ok(value);
          return "screen" in value
            ? { model: { path: value.path, screen: value.screen }, observation: value }
            : value.status === "refused"
              ? {
                  model: {
                    status: "refused",
                    reason: value.reason,
                    executed: value.executed,
                    next: "",
                  },
                  observation: value,
                }
              : { model: { status: "acknowledged", next: "" }, observation: value };
        },
      },
    };
    try {
      const changed = await oraclePool.query(
        "UPDATE messages SET body=$1 WHERE thread_id=$2 AND sender_person_id=$3 AND body=$4",
        [
          "Controlled persistence mismatch",
          seat.identity.thread,
          seat.identity.person,
          body.trim(),
        ],
      );
      assert.equal(changed.rowCount, 1);
      await assert.rejects(replayUiOperations(record, observedSeat), UiContractViolation);
      // A discovery that completed with the violation carries no capture; its replay judges the same body.
      const violating = { ...structuredClone(record), capture: null };
      observation = 0;
      await assert.rejects(replayUiOperations(violating, observedSeat), UiContractViolation);
      await oraclePool.query(
        "UPDATE messages SET body=$1 WHERE thread_id=$2 AND sender_person_id=$3 AND body=$4",
        [
          body.trim(),
          seat.identity.thread,
          seat.identity.person,
          "Controlled persistence mismatch",
        ],
      );
      observation = 0;
      assert.deepEqual((await replayUiOperations(violating, observedSeat)).capture, record.capture);
      observation = 0;
      const unrelated = new assert.AssertionError({ message: "ui-message-persistence unrelated" });
      await assert.rejects(
        replayUiOperations(record, {
          ...observedSeat,
          oracle: async () => {
            throw unrelated;
          },
        }),
        (error: unknown) => error === unrelated,
      );
      assert.equal(JSON.stringify(record), original);
    } finally {
      await oraclePool.end();
    }
    const path = join(store, "ui-record.json"),
      saved = await readFile(path);
    await writeFile(path, "{}");
    assert.throws(() => recorder.checkpoint());
    await writeFile(path, saved);
    assert.throws(() => uiRecording(record, store, []));
    await closeSeat();
    const { roundtripWriterOriginal } = await import(
      "../../../packages/evals/src/quality-writer-roundtrip-fixture.ts"
    );
    const { finding } = await import("../../../packages/evals/src/quality-github-fixture.ts");
    const { runQualityReplay } = await import("../../backend/src/testing/quality-record-owner.ts");
    const { readEvidence, summarizeReplay } = await import(
      "../../backend/src/testing/quality-admission.ts"
    );
    const bytes = Buffer.from(original);
    console.log(JSON.stringify({ proof: "controlled-ui-capacity", recordBytes: bytes.length }));
    const downloaded = await roundtripWriterOriginal(bytes, {
      ...finding(),
      occurrence: record.trialId,
      sourceSha: options.sourceSha,
      mainSha: options.executionSha,
      originalDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    });
    assert.deepEqual(downloaded, bytes);
    const owned = await runQualityReplay(
      readEvidence(JSON.parse(downloaded.toString())),
      options.executionSha,
      {
        databaseUrl: process.env.DATABASE_URL ?? "",
        budgetMs: 120000,
      },
    );
    const summary = summarizeReplay(record, owned, options.executionSha);
    assert.equal(summary.status, "passed", JSON.stringify(summary));
    assert.ok(summary.completedChecks > 0);
    const fault = uiGoldenCases.find((item) => !item.sendAvailable);
    assert.ok(fault);
    const faultDirectory = join(temporary, "fault");
    await mkdir(faultDirectory);
    let refusedPosts = 0;
    stage = "fault-setup";
    seat = await openUiSession({
      ...options,
      temporary: faultDirectory,
      beforeCall: () => {},
      afterSignin: async (page) => {
        await page.route("**/conversations/**", async (route) => {
          if (route.request().method() === "POST") {
            refusedPosts++;
            await route.fulfill({
              status: 503,
              contentType: "text/plain",
              body: "Sending unavailable",
            });
          } else await route.continue();
        });
      },
    });
    const pool = new pg.Pool({ connectionString: seat.identity.database });
    stage = "fault-replay";
    try {
      const count = async () =>
        Number(
          (
            await pool.query<{ count: string }>(
              "SELECT count(*) FROM messages WHERE thread_id=$1 AND sender_person_id=$2",
              [seat?.identity.thread, seat?.identity.person],
            )
          ).rows[0]?.count,
        );
      const before = await count();
      await assert.rejects(
        replayUiOperations(record, seat, (observation) => {
          lastReplayObservation = observation;
        }),
        (error: unknown) =>
          error instanceof Error &&
          error.cause instanceof Error &&
          error.cause.message.includes("upstream produced private diagnostic output"),
      );
      assert.equal(refusedPosts, 1);
      assert.equal(seat.boundary.phase(), "private_output");
      assert.equal((await count()) - before, fault.delivered);
      assert.ok(
        (await readdir(join(faultDirectory, "upstream"))).some((name) =>
          name.startsWith("console-"),
        ),
      );
    } finally {
      await pool.end();
    }
    await closeSeat();
    progress();
    assert.equal(existsSync(join(faultDirectory, "upstream")), false);
    const closingDirectory = join(temporary, "closing");
    await mkdir(closingDirectory);
    let contextClosed = false;
    stage = "closing-setup";
    seat = await openUiSession({
      ...options,
      temporary: closingDirectory,
      beforeCall: () => {},
      afterSignin: async (page) => {
        page.context().once("close", () => {
          contextClosed = true;
        });
      },
    });
    const database = new URL(seat.identity.database).pathname.slice(1);
    assert.ok(database.startsWith(`mw_test_${process.env.MW_TEST_DB_KEY}_`));
    const originalClose = Client.prototype.close;
    const failedCloses: string[] = [];
    const spy = mock.method(Client.prototype, "close", async function (this: Client) {
      const name = this.getServerVersion()?.name ?? "unknown";
      await originalClose.call(this);
      if (name === "api") {
        failedCloses.push(name);
        throw new Error("controlled public client release failure");
      }
    });
    const failedSeat = seat;
    seat = undefined;
    try {
      assert.equal(await failedSeat.close(), false);
      assert.deepEqual(failedCloses, ["api"]);
    } finally {
      spy.mock.restore();
    }
    assert.equal(contextClosed, true);
    assert.equal(existsSync(join(closingDirectory, "upstream")), false);
    const observer = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      assert.deepEqual(
        (await observer.query("SELECT datname FROM pg_database WHERE datname=$1", [database])).rows,
        [],
      );
    } finally {
      await observer.end();
    }
  } catch (error) {
    progress();
    console.log(JSON.stringify({ lastReplayObservation }));
    throw error;
  } finally {
    try {
      await closeSeat();
    } finally {
      try {
        await dropTestDatabases();
        const observer = new pg.Pool({ connectionString: process.env.DATABASE_URL });
        try {
          const prefix = `mw_test_${process.env.MW_TEST_DB_KEY}_`;
          assert.deepEqual(
            (
              await observer.query(
                "SELECT datname FROM pg_database WHERE left(datname,length($1))=$1",
                [prefix],
              )
            ).rows,
            [],
          );
        } finally {
          await observer.end();
        }
      } finally {
        await rm(temporary, { recursive: true, force: true });
        assert.equal(existsSync(temporary), false);
        console.log(
          JSON.stringify({ phase: "removed", temporary, databaseKey: process.env.MW_TEST_DB_KEY }),
        );
      }
    }
  }
});

test("identity reads retry one bounded rate refusal without accepting missing or stale authentication", {
  timeout: 90000,
}, async () => {
  process.env.DATABASE_URL = qualityDatabaseUrl(process.env.DATABASE_URL ?? "").toString();
  const temporary = await mkdtemp(join(tmpdir(), "quality-identity-test-"));
  process.env.MW_TEST_DB_KEY = `ident${createHash("sha256").update(temporary).digest("hex").slice(0, 10)}`;
  const { buildTemplateDatabase, dropTestDatabases } = await import("@matchwire/db/testing");
  const { openUiSession } = await import("../helpers/quality-ui-session.ts");
  const controller = new AbortController();
  let seat: Awaited<ReturnType<typeof openUiSession>> | undefined;
  let mode = "once",
    attempts = 0;
  try {
    await buildTemplateDatabase();
    seat = await openUiSession({
      seed: 7,
      sourceSha: "a".repeat(40),
      executionSha: "a".repeat(40),
      temporary,
      deadline: Date.now() + 60000,
      signal: controller.signal,
      beforeCall: () => {},
      afterSignin: async (page) => {
        const original = globalThis.fetch;
        mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
          if (String(args[0]) !== new URL("/api/auth/get-session", page.url()).href)
            return original(...args);
          attempts++;
          if (mode === "once" && attempts > 1) return original(...args);
          if (mode === "foreign" && attempts > 1)
            return Response.json({
              session: { id: randomUUID(), userId: randomUUID() },
              user: { id: randomUUID() },
            });
          if (mode === "expired") {
            const pool = new pg.Pool({ connectionString: seat?.identity.database });
            try {
              await pool.query(
                "UPDATE candidate_auth_sessions SET expires_at=now()-interval '1 second'",
              );
            } finally {
              await pool.end();
            }
            return original(...args);
          }
          if (mode === "abort") controller.abort();
          return new Response("{}", {
            status: 429,
            headers:
              mode === "missing" ? {} : { "x-retry-after": mode === "deadline" ? "3600" : "1" },
          });
        });
      },
    });
    const before = seat.measurements.identityChecks;
    await seat.verifyIdentity();
    assert.equal(attempts, 2);
    assert.equal(seat.measurements.identityChecks - before, 2);
    for (const [next, count] of [
      ["missing", 1],
      ["deadline", 1],
      ["repeat", 2],
      ["foreign", 2],
      ["expired", 1],
      ["abort", 1],
    ] as const) {
      mode = next;
      attempts = 0;
      await assert.rejects(seat.verifyIdentity());
      assert.equal(attempts, count, next);
    }
  } finally {
    mock.restoreAll();
    if (seat) assert.equal(await seat.close(), true);
    await dropTestDatabases();
    await rm(temporary, { recursive: true, force: true });
  }
});
