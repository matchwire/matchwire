import { fileURLToPath } from "node:url";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import {
  startEnvelopeSink,
  startProbeChild,
  startProbePeer,
} from "@matchwire/observability/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * What a failed job's event carries, read off the wire of a worker-shaped
 * process (ADR-0020). A child loads `instrument.mjs` the way the start command
 * in `railway/worker.json` does (`--import`), calls `startObservability()`, and
 * runs a real Graphile Worker (concurrency 2, no crontab, a schema of its own)
 * on probe tasks — through the worker's own two halves, `runJobOnItsOwnScope`
 * put around every task by `@matchwire/jobs`'s `aroundEveryJob` and
 * `captureJobError` on `job:error`, loaded from source.
 *
 * Three jobs. The first two overlap: the second sets its tag and writes its
 * lines once the first has, and the first raises one turn after both have — so
 * on a shared scope the second is always the last writer. The second throws a
 * value that is no Error. The third starts after both have failed, when the
 * runner has logged their failures. Each job writes one line through `console`
 * and one through the logger the runner hands it. Last, one error is raised
 * outside any job.
 *
 * Each job also calls a peer once through fetch, with a method of its own
 * (a path is cut from the record). The second calls once the first's response
 * has been read and the third after both, so the later calls go over a
 * connection an earlier job opened — where the SDK by itself would put the
 * record on the opener's scope, and the init's `beforeBreadcrumb` puts it on
 * the caller's (ADR-0020).
 */
const BACKEND_ROOT = fileURLToPath(new URL("..", import.meta.url));

// The child follows `startProbeChild`'s protocol: one `PORT=<n>` line once it
// is ready — here, once the runner has started; it listens nowhere, so the
// number is 0 — and its work when stdin ends. A job that never completes, or
// a runner that never stops, would leave it waiting with a runner that keeps
// it alive, so it ends itself at a time the test fixes before it starts the
// child — earlier than the test's own budget, start-up included.
const JOB_METHODS = { one: "PUT", two: "PATCH", three: "DELETE" } as const;
const PROBE_WORKER = `
import { aroundEveryJob } from "@matchwire/jobs";
import { shutdownObservability, startObservability } from "@matchwire/observability";
import * as Sentry from "@sentry/node";
import { run } from "graphile-worker";
import { captureJobError, runJobOnItsOwnScope } from "./src/worker-job-scope.ts";
setTimeout(() => {
  console.error("the probe worker did not finish");
  process.exit(1);
}, Number(process.env.PROBE_GIVE_UP_AT) - Date.now());
startObservability();
const arrived = { one: Promise.withResolvers(), two: Promise.withResolvers() };
const methods = ${JSON.stringify(JOB_METHODS)};
const mark = async (who, helpers) => {
  Sentry.getIsolationScope().setTag("who", who);
  console.log("probe-crumb-console-" + who);
  helpers.logger.info("probe-crumb-logger-" + who);
  await (await fetch(process.env.PROBE_PEER + "/peer/probe-job-path", { method: methods[who] })).text();
  await new Promise((done) => setImmediate(done));
};
const tasks = {
  probe_one: async (_payload, helpers) => {
    await mark("one", helpers);
    arrived.one.resolve();
    await arrived.two.promise;
    await new Promise((done) => setImmediate(done));
    throw new Error("raised in probe_one");
  },
  probe_two: async (_payload, helpers) => {
    await arrived.one.promise;
    await mark("two", helpers);
    arrived.two.resolve();
    throw "probe_two threw no Error";
  },
  probe_three: async (_payload, helpers) => {
    await mark("three", helpers);
    throw new Error("raised in probe_three");
  },
};
const runner = await run({
  connectionString: process.env.DATABASE_URL,
  schema: process.env.PROBE_SCHEMA,
  taskList: process.env.PROBE_NO_SCOPE ? tasks : aroundEveryJob(tasks, runJobOnItsOwnScope),
  concurrency: 2,
  crontab: "",
});
runner.events.on("job:error", captureJobError);
const completed = (count) =>
  new Promise((done) => {
    let seen = 0;
    runner.events.on("job:complete", () => {
      seen += 1;
      if (seen === count) done();
    });
  });
console.log("PORT=0");
process.stdin.resume().once("end", async () => {
  try {
    const overlapping = completed(2);
    await runner.addJob("probe_one", {}, { maxAttempts: 1 });
    await runner.addJob("probe_two", {}, { maxAttempts: 1 });
    await overlapping;
    const after = completed(1);
    await runner.addJob("probe_three", {}, { maxAttempts: 1 });
    await after;
    Sentry.captureException(new Error("raised outside a job"));
    await runner.stop();
    await Sentry.flush(10_000);
    await shutdownObservability();
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
});
`;

// One child per test: it loads the worker's module graph through tsx, installs
// a queue schema and runs three jobs — 3 to 12 seconds here, measured with
// other gates running beside it; the budget leaves room for a 2-core runner.
const CHILD_BUDGET_MS = 60_000;
/** How long the child has from the moment the test starts it: less than the budget, so its own report is the failure. */
const CHILD_GIVE_UP_MS = 45_000;

interface JobEvent {
  tags?: Record<string, string>;
  contexts?: { job?: unknown };
  breadcrumbs?: { message?: string; data?: { url?: unknown; "http.method"?: string } }[];
  exception?: { values?: { value?: string }[] };
}

let t: TestDb;
let children = 0;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

async function captureWorkerRun(backend: "none" | "langfuse", scope: "per job" | "shared") {
  const sink = await startEnvelopeSink();
  const traces = await startProbePeer();
  const peer = await startProbePeer();
  children += 1;
  try {
    const child = await startProbeChild({
      cwd: BACKEND_ROOT,
      nodeArgs: ["--import", "./instrument.mjs", "--import", "tsx"],
      script: PROBE_WORKER,
      env: {
        SENTRY_DSN: sink.dsn,
        DATABASE_URL: t.url,
        PROBE_PEER: peer.origin,
        // Each child's queue is its own, so its three jobs are 1, 2 and 3.
        PROBE_SCHEMA: `probe_worker_${children}`,
        PROBE_GIVE_UP_AT: String(Date.now() + CHILD_GIVE_UP_MS),
        ...(backend === "langfuse"
          ? {
              LANGFUSE_PUBLIC_KEY: "pk-lf-probe",
              LANGFUSE_SECRET_KEY: "sk-lf-probe",
              LANGFUSE_BASE_URL: traces.origin,
            }
          : {}),
        ...(scope === "shared" ? { PROBE_NO_SCOPE: "1" } : {}),
      },
    });
    await child.finish();
    const events = sink
      .items()
      .filter(({ type }) => type === "event")
      .map(({ payload }) => payload as JobEvent);
    return {
      events,
      ofTask: (task: string) => events.filter(({ tags }) => tags?.task === task),
      outside: events.filter(({ tags }) => tags?.task === undefined),
      peer: peer.origin,
      connections: Object.fromEntries(
        peer.received().map(({ method, connection }) => [method, connection]),
      ),
    };
  } finally {
    await peer.close();
    await traces.close();
    await sink.close();
  }
}

const messagesOf = ({ breadcrumbs }: JobEvent) =>
  (breadcrumbs ?? []).map(({ message }) => message ?? "");
/** The probe's own lines on an event, by the mark each carries — the logger's line has the runner's prefix before it. */
const crumbsOf = (event: JobEvent) =>
  messagesOf(event)
    .flatMap((line) => line.match(/probe-crumb-[a-z]+-[a-z]+/g) ?? [])
    .sort();
const ownCrumbs = (who: string) => [`probe-crumb-console-${who}`, `probe-crumb-logger-${who}`];
/** The records on an event that name the peer: where each call went and its method. */
const fetchRecordsOf = ({ breadcrumbs }: JobEvent, peer: string) =>
  (breadcrumbs ?? []).flatMap(({ data }) =>
    typeof data?.url === "string" && data.url.startsWith(peer)
      ? [{ url: data.url, method: data["http.method"] }]
      : [],
  );
const runnerFailureLines = (event: JobEvent) =>
  messagesOf(event).filter((line) => line.includes("Failed task"));
const raisedValueOf = ({ exception }: JobEvent) => exception?.values?.[0]?.value;

describe("a worker's failed jobs, off the wire", () => {
  describe.each(["none", "langfuse"] as const)("trace backend %s", (backend) => {
    it("reports each failed attempt once, on its own job's scope: its tag, its two lines, its task and job — and nothing of another job", {
      timeout: CHILD_BUDGET_MS,
    }, async () => {
      const { events, ofTask, outside, peer, connections } = await captureWorkerRun(
        backend,
        "per job",
      );

      // One event per failed attempt — the job that threw no Error included —
      // and the one raised outside.
      expect(events).toHaveLength(4);
      const jobs = [
        { task: "probe_one", who: "one", id: "1", value: "raised in probe_one" },
        // Graphile Worker's own wording for a thrown value that is no Error.
        { task: "probe_two", who: "two", id: "2", value: "An error occurred" },
        { task: "probe_three", who: "three", id: "3", value: "raised in probe_three" },
      ] as const;
      for (const { task, who, id, value } of jobs) {
        const reported = ofTask(task);
        expect(reported, task).toHaveLength(1);
        const [event = {}] = reported;
        expect(raisedValueOf(event), task).toBe(value);
        expect(event.contexts?.job, task).toEqual({ id, attempts: 1, maxAttempts: 1 });
        expect(event.tags?.who, task).toBe(who);
        expect(crumbsOf(event), task).toEqual(ownCrumbs(who));
        // Its one call to the peer, and no other job's: scheme and host only.
        expect(fetchRecordsOf(event, peer), task).toEqual([
          { url: peer, method: JOB_METHODS[who] },
        ]);
      }
      // The premise of that: the second and third jobs' calls arrived on the
      // connection the first job opened.
      expect(connections.PATCH).toBe(connections.PUT);
      expect(connections.DELETE).toBe(connections.PUT);
      // The job that started after the other two failed carries none of what
      // the runner logged about them — and the control below shows the runner
      // did log it, on the scope a job's is copied from.
      const [third = {}] = ofTask("probe_three");
      expect(runnerFailureLines(third)).toEqual([]);

      // Outside any job: no job's tag and no job's line, and the runner's
      // three failure lines, which no job's scope took with it.
      expect(outside).toHaveLength(1);
      const [raisedOutside = {}] = outside;
      expect(raisedValueOf(raisedOutside)).toBe("raised outside a job");
      expect(raisedOutside.tags ?? {}).not.toHaveProperty("who");
      expect(crumbsOf(raisedOutside)).toEqual([]);
      expect(runnerFailureLines(raisedOutside)).toHaveLength(3);
    });

    // Sensitivity control: the same child with nothing around its tasks puts
    // the second job's tag and lines on the first job's event, and the runner's
    // lines about the first two on the third's. If this goes red, the runner or
    // an SDK default moved and the test above may be looking at nothing.
    it("control: with nothing around the tasks, the first job's event carries the second's tag and lines", {
      timeout: CHILD_BUDGET_MS,
    }, async () => {
      const { ofTask } = await captureWorkerRun(backend, "shared");

      expect(ofTask("probe_one")).toHaveLength(1);
      const [first = {}] = ofTask("probe_one");
      expect(first.tags?.who).toBe("two");
      expect(crumbsOf(first)).toEqual([...ownCrumbs("one"), ...ownCrumbs("two")].sort());
      const [third = {}] = ofTask("probe_three");
      expect(runnerFailureLines(third)).toHaveLength(2);
    });
  });
});
