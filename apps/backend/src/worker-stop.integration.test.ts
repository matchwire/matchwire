import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { STOP_FORCE_AFTER_MS } from "./worker-stop";

/**
 * How the worker process ends on a stop signal, measured on real processes
 * (ADR-0048). Graphile Worker's own signal handlers stop the runner and then
 * send the same signal to the process again, which kills it before any
 * statement after the runner's promise runs — the span flush and the pool's
 * close included. The worker takes its stop signals itself, so those
 * statements run and the process ends with code 0.
 *
 * Two kinds of child. The worker itself, started the way the start command in
 * `railway/worker.json` starts it (`--import` of `instrument.mjs`), on its own
 * source through tsx because the integration lane builds only the packages it
 * depends on. And a probe that runs a real Graphile Worker through the
 * worker's own stop (`./src/worker-stop.ts`) on one job that is still running
 * when the signal arrives — once as the worker runs it, once with the library's
 * handlers left on, the control that shows the measurement can see the
 * difference.
 */
const BACKEND_ROOT = fileURLToPath(new URL("..", import.meta.url));

// The pool's idle connections time out after ten seconds (pg's default); an
// end that waited for them would take that long. Measured end after the
// signal: 54–75 ms here; the budget leaves room for a 2-core runner under load.
const END_BUDGET_MS = 3_000;
// Start-up loads the worker's module graph through tsx and installs the queue
// schema: a few seconds here, more beside other gates.
const CHILD_TEST_BUDGET_MS = 60_000;
const READY_BUDGET_MS = 45_000;

// The line Graphile Worker's own signal handler logs when it takes a stop
// signal. With both handlers on, the worker's still catches the signal the
// library sends again and the process still ends with code 0 — two owners of
// one stop, racing — so the worker's run asserts the line is absent, and the
// control, which runs the library's handler, asserts it is there: a change of
// the library's wording turns the control red instead of silencing the check.
const LIBRARY_HANDLER_LINE = "attempting global graceful shutdown";

const PROBE_WORKER = `
import { getDb } from "@matchwire/db";
import { run } from "graphile-worker";
import { endWhenStopped, stopOnSignals } from "./src/worker-stop.ts";
setTimeout(() => {
  console.error("the probe worker did not finish");
  process.exit(1);
}, Number(process.env.PROBE_GIVE_UP_AT) - Date.now()).unref();
const ownSignals = process.env.PROBE_LIBRARY_SIGNALS !== "1";
let stopping;
const runner = await run({
  connectionString: process.env.DATABASE_URL,
  schema: process.env.PROBE_SCHEMA,
  taskList: {
    probe_hold: async () => {
      console.log("PROBE_JOB_STARTED");
      if (process.env.PROBE_JOB_NEVER_ENDS === "1") {
        // Code a failed job leaves running, holding the event loop.
        setInterval(() => {}, 1_000);
        await new Promise(() => {});
      }
      await stopping;
      const { rows } = await getDb().$client.query("select 1 as one");
      console.log("PROBE_JOB_QUERIED " + rows[0].one);
    },
  },
  concurrency: 1,
  crontab: "",
  noHandleSignals: ownSignals,
});
stopping = new Promise((done) => runner.events.once("pool:gracefulShutdown", done));
runner.events.on("job:complete", ({ error }) => {
  console.log("PROBE_JOB_COMPLETE " + (error ? "error" : "ok"));
});
const stop = ownSignals ? stopOnSignals(runner) : { forced: false };
await runner.addJob("probe_hold", {}, { maxAttempts: 1 });
await endWhenStopped(runner, stop);
console.log("PROBE_ENDED");
`;

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Milliseconds from the signal to the exit. */
  afterSignal: number;
  stdout: string;
  stderr: string;
}

interface Started {
  /** Resolves once a stdout line contains `text`. */
  printed(text: string): Promise<void>;
  /** Send `signal` and resolve with how the process ended. */
  signalAndWait(signal: NodeJS.Signals): Promise<Ended>;
}

let t: TestDb;
let schemas = 0;
const running = new Set<ChildProcessWithoutNullStreams>();

beforeAll(async () => {
  t = await createTestDb();
});

afterEach(() => {
  for (const child of running) child.kill("SIGKILL");
  running.clear();
});

afterAll(async () => {
  await t.drop();
});

function start(args: string[], env: Record<string, string>): Started {
  const child = spawn(process.execPath, args, {
    cwd: BACKEND_ROOT,
    env: { DATABASE_URL: t.url, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  running.add(child);
  let stdout = "";
  let stderr = "";
  const waiters: { text: string; done: () => void }[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    for (const waiter of waiters.filter(({ text }) => stdout.includes(text))) waiter.done();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = once(child, "exit").then(([code, signal]) => {
    running.delete(child);
    return { code: code as number | null, signal: signal as NodeJS.Signals | null };
  });
  return {
    printed: (text) =>
      new Promise<void>((resolve, reject) => {
        if (stdout.includes(text)) return resolve();
        const timer = setTimeout(
          () => reject(new Error(`no "${text}" within ${READY_BUDGET_MS} ms: ${stdout}${stderr}`)),
          READY_BUDGET_MS,
        );
        waiters.push({
          text,
          done: () => {
            clearTimeout(timer);
            resolve();
          },
        });
        void exited.then(({ code, signal }) => {
          clearTimeout(timer);
          reject(new Error(`exited (${code ?? signal}) before "${text}": ${stdout}${stderr}`));
        });
      }),
    signalAndWait: async (signal) => {
      const sentAt = performance.now();
      child.kill(signal);
      const { code, signal: endedBy } = await exited;
      return { code, signal: endedBy, afterSignal: performance.now() - sentAt, stdout, stderr };
    },
  };
}

describe("the worker process on a stop signal", () => {
  it.each(["SIGTERM", "SIGINT"] as const)(
    "ends with code 0 on %s, well before its pool's idle connections time out",
    { timeout: CHILD_TEST_BUDGET_MS },
    async (signal) => {
      const worker = start(
        [
          "--import",
          "./instrument.mjs",
          "--import",
          "tsx",
          "--enable-source-maps",
          "src/worker.ts",
        ],
        {},
      );
      // The boot has used the pool by now: both migration waits query it.
      await worker.printed("Worker connected and looking for jobs");
      const ended = await worker.signalAndWait(signal);
      expect(ended, ended.stderr).toMatchObject({ code: 0, signal: null });
      expect(ended.afterSignal).toBeLessThan(END_BUDGET_MS);
      expect(ended.stdout + ended.stderr).not.toContain(LIBRARY_HANDLER_LINE);
    },
  );
});

describe("a job still running when the stop signal arrives", () => {
  const startProbe = async (env: Record<string, string> = {}) => {
    schemas += 1;
    const schema = `probe_stop_${schemas}`;
    const probe = start(["--import", "tsx", "--input-type=module", "-e", PROBE_WORKER], {
      PROBE_SCHEMA: schema,
      PROBE_GIVE_UP_AT: String(Date.now() + READY_BUDGET_MS),
      ...env,
    });
    await probe.printed("PROBE_JOB_STARTED");
    return Object.assign(probe, { schema });
  };
  const runProbe = async (libraryHandlers: boolean) => {
    const probe = await startProbe(libraryHandlers ? { PROBE_LIBRARY_SIGNALS: "1" } : {});
    return probe.signalAndWait("SIGTERM");
  };

  it("finishes — querying the pool after the signal — before the process ends with code 0", {
    timeout: CHILD_TEST_BUDGET_MS,
  }, async () => {
    const ended = await runProbe(false);
    expect(ended, ended.stderr).toMatchObject({ code: 0, signal: null });
    const lines = ended.stdout.split("\n");
    expect(lines.filter((line) => line.startsWith("PROBE_"))).toEqual([
      "PROBE_JOB_STARTED",
      "PROBE_JOB_QUERIED 1",
      "PROBE_JOB_COMPLETE ok",
      "PROBE_ENDED",
    ]);
    expect(ended.afterSignal).toBeLessThan(END_BUDGET_MS);
    expect(ended.stdout + ended.stderr).not.toContain(LIBRARY_HANDLER_LINE);
  });

  // A job whose code never ends keeps the graceful stop waiting; five seconds
  // after the one signal — Railway's stop sends no second — the stop fails it,
  // and the process ends itself rather than staying alive under the code the
  // failed job left running.
  it("is failed five seconds after a single signal, and the process then ends itself with code 1", {
    timeout: CHILD_TEST_BUDGET_MS,
  }, async () => {
    const probe = await startProbe({ PROBE_JOB_NEVER_ENDS: "1" });
    const ended = await probe.signalAndWait("SIGTERM");
    expect(ended, ended.stderr).toMatchObject({ code: 1, signal: null });
    expect(ended.stderr).not.toContain("the probe worker did not finish");
    expect(ended.stdout).not.toContain("PROBE_ENDED");
    // The wait before the force, then Graphile Worker's forced stop, which
    // gives a job's release five seconds.
    expect(ended.afterSignal).toBeGreaterThanOrEqual(STOP_FORCE_AFTER_MS);
    expect(ended.afterSignal).toBeLessThan(STOP_FORCE_AFTER_MS + 5_000 + END_BUDGET_MS);
    // The job was failed by the forced stop, and its lock released.
    const { rows } = await t.pool.query<{ locked_at: Date | null; last_error: string | null }>(
      `select locked_at, last_error from ${probe.schema}._private_jobs`,
    );
    expect(rows).toEqual([
      {
        locked_at: null,
        last_error: expect.stringContaining(
          `did not finish within ${STOP_FORCE_AFTER_MS / 1000} seconds of the stop signal`,
        ),
      },
    ]);
  });

  // The control: with Graphile Worker's handlers on, the same probe dies by
  // the signal it sent itself again, after the job and before the end. Red here
  // means the library's default changed, and the two measurements above may
  // see nothing.
  it("is the control: under Graphile Worker's own handlers the process dies by the signal before its end runs", {
    timeout: CHILD_TEST_BUDGET_MS,
  }, async () => {
    const ended = await runProbe(true);
    expect(ended).toMatchObject({ code: null, signal: "SIGTERM" });
    expect(ended.stdout + ended.stderr).toContain(LIBRARY_HANDLER_LINE);
    expect(ended.stdout).toContain("PROBE_JOB_COMPLETE ok");
    expect(ended.stdout).not.toContain("PROBE_ENDED");
  });
});
