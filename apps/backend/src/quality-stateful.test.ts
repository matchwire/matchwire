import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, expect, it } from "vitest";
import { runCampaign, enabled, type World } from "./testing/quality-stateful";
import {
  campaignConfig,
  campaignRecord,
  initialRecord,
  serializeCampaign,
} from "./testing/quality-stateful-record";
import { parseCli, supervise, type SuperviseTimer } from "./testing/quality-stateful-cli";
import { smokeTrace, type QualityStep } from "./testing/quality-trace";

const sha = "a".repeat(40),
  dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "quality-stateful-"));
  dirs.push(dir);
  return dir;
}
/**
 * A supervisor clock whose worker-run deadline — the first one armed — fires
 * once `reached()` holds instead of after its budget: the hard-termination
 * tests need the forked worker to have written its state BEFORE the deadline,
 * and a fork's start-up time is no fixed fraction of any budget. Every other
 * timer (the SIGKILL grace, the cleanup run's deadline) stays on the wall clock.
 * A worker that never gets there is still stopped — after `WORKER_GIVE_UP_MS`,
 * where the assertions fail — so a broken fixture leaks no detached process.
 */
const WORKER_GIVE_UP_MS = 15_000;
function deadlineOnceReached(reached: () => boolean): SuperviseTimer {
  let workerDeadlineArmed = false;
  return (fire, ms, purpose) => {
    if (purpose !== "deadline" || workerDeadlineArmed) {
      const handle = setTimeout(fire, ms);
      return { cancel: () => clearTimeout(handle) };
    }
    workerDeadlineArmed = true;
    const cancel = () => {
      clearInterval(poll);
      clearTimeout(giveUp);
    };
    const poll = setInterval(() => {
      if (!reached()) return;
      cancel();
      fire();
    }, 10);
    const giveUp = setTimeout(() => {
      cancel();
      fire();
    }, WORKER_GIVE_UP_MS);
    return { cancel };
  };
}
function fixture(fail?: (step: QualityStep, world: number) => boolean) {
  let active = false,
    opened = 0,
    closed = 0;
  const sequences: string[][] = [];
  return {
    sequences,
    counts: () => ({ opened, closed }),
    async createWorld(): Promise<World> {
      expect(active).toBe(false);
      active = true;
      opened++;
      const index = opened,
        sequence: string[] = [];
      sequences.push(sequence);
      return {
        driver: {
          refs: new Map([
            ["candidate", "candidate"],
            ["job", "job"],
            ["outsider", "outsider"],
          ]),
          async call(step) {
            sequence.push(step.contract);
            if (step.expect === "refusal")
              return {
                isError: true,
                content: [{ type: "text", text: JSON.stringify({ error: { code: "forbidden" } }) }],
              };
            return { structuredContent: { jobId: "00000000-0000-4000-8000-000000000000" } };
          },
          async check(step) {
            return !fail?.(step, index);
          },
        },
        async close() {
          expect(active).toBe(true);
          active = false;
          closed++;
        },
      };
    },
  };
}
it("AC1: traverses all six contracts in different valid orders and keeps every world serial", async () => {
  const worldFixture = fixture();
  const result = await runCampaign(
    { seed: 1849, trials: 20 },
    { executionSha: sha, ...worldFixture },
  );
  expect(result.termination).toBe("passed");
  expect(result.counts.trials).toBe(20);
  expect(worldFixture.counts().opened).toBe(worldFixture.counts().closed);
  expect(new Set(worldFixture.sequences.flat())).toEqual(
    new Set(smokeTrace(sha).steps.map((s) => s.contract)),
  );
  expect(new Set(worldFixture.sequences.map((s) => s.join(","))).size).toBeGreaterThan(1);
  for (const sequence of worldFixture.sequences) {
    const model = { saved: false, draftCreated: false };
    for (const name of sequence) {
      const step = smokeTrace(sha).steps.find((s) => s.contract === name)!;
      expect(enabled(model, step)).toBe(true);
      if (name === "private-save") model.saved = true;
      if (name === "draft-created") model.draftCreated = true;
    }
  }
  expect(result.counts.generatedSteps).toBe(
    result.counts.skippedSteps + result.counts.sentSteps + result.counts.unvisitedSteps,
  );
  expect(result.counts.sentSteps).toBe(worldFixture.sequences.flat().length);
});
it("AC2: preserves the failing identity while command shrink retains its state dependency", async () => {
  const worldFixture = fixture((s) => s.contract === "hidden-save");
  const result = await runCampaign({ seed: 1849 }, { executionSha: sha, ...worldFixture });
  expect(result).toMatchObject({
    termination: "contract_violation",
    shrink: "complete",
    finalReplay: "reproduced",
    finding: { actor: "employer", tool: "list_job_interests", contract: "hidden-save" },
  });
  expect(result.trace?.steps.map((s) => s.contract)).toEqual(["private-save", "hidden-save"]);
  expect(result.counts.originalSteps).toBeGreaterThan(result.counts.reducedSteps);
  expect(worldFixture.counts().opened).toBe(worldFixture.counts().closed);
  const repeated = await runCampaign(
    { ...result.config, path: result.path, commandPath: result.commandPath },
    { executionSha: sha, ...fixture((s) => s.contract === "hidden-save") },
  );
  expect(repeated.trace).toEqual(result.trace);
});
it("AC3: an environment failure during shrinking stops it and preserves the original finding", async () => {
  const worldFixture = fixture((s) => s.contract === "hidden-save");
  let found = false;
  const result = await runCampaign(
    { seed: 1849 },
    {
      executionSha: sha,
      checkpoint: (r) => {
        found ||= r.finding !== null;
      },
      createWorld: async () => {
        if (found) throw new Error("private-token https://secret.invalid");
        return worldFixture.createWorld();
      },
    },
  );
  expect(result).toMatchObject({
    termination: "environment_error",
    shrink: "interrupted",
    finalReplay: "unmeasured",
    finding: { contract: "hidden-save" },
  });
  expect(result.trace).toEqual(result.originalTrace);
  expect(serializeCampaign(result)).not.toContain("secret");
});
it("AC3: another contract failure is never accepted as the first finding's shrink", async () => {
  let found = false;
  const worldFixture = fixture(
    (s) => s.contract === "hidden-save" || (found && s.contract === "private-save"),
  );
  const result = await runCampaign(
    { seed: 1849 },
    {
      executionSha: sha,
      ...worldFixture,
      checkpoint: (r) => {
        found ||= r.finding !== null;
      },
    },
  );
  expect(result.finding?.contract).toBe("hidden-save");
  expect(result.trace?.steps.at(-1)?.contract).toBe("hidden-save");
  expect(result.finalReplay).toBe("different_failure");
});
it("AC4: world, request, time and interruption budgets are non-successful", async () => {
  const worldFixture = fixture();
  const capped = await runCampaign(
    { trials: 20, maxWorlds: 1 },
    { executionSha: sha, ...worldFixture },
  );
  expect(capped.termination).toBe("budget_exhausted");
  expect(capped.counts.worlds).toBe(1);
  const steps = await runCampaign(
    { maxSteps: 1 },
    { executionSha: sha, ...fixture(), replay: smokeTrace(sha) },
  );
  expect(steps.termination).toBe("budget_exhausted");
  expect(steps.counts.sentSteps).toBe(1);
  let clock = 0;
  const timed = await runCampaign(
    { timeoutMs: 1 },
    {
      executionSha: sha,
      now: () => clock,
      createWorld: async () => {
        clock = 2;
        return fixture().createWorld();
      },
    },
  );
  expect(timed).toMatchObject({
    termination: "budget_exhausted",
    counts: { worlds: 1, sentSteps: 0 },
  });
  const controller = new AbortController();
  controller.abort();
  expect(
    (await runCampaign({}, { executionSha: sha, ...fixture(), signal: controller.signal }))
      .termination,
  ).toBe("interrupted");
  const shrunk = await runCampaign(
    { seed: 1849, maxWorlds: 2 },
    { executionSha: sha, ...fixture((s) => s.contract === "hidden-save") },
  );
  expect(shrunk.termination).not.toBe("passed");
});
it("AC4: all-skip trials have a finite discard budget and never count as valid trials", async () => {
  // Find a deterministic one-command campaign whose first candidate skips; no product expectation changes.
  let discarded = false;
  for (let seed = 0; seed < 50 && !discarded; seed++) {
    const result = await runCampaign(
      { seed, maxSteps: 1, trials: 1, maxDiscards: 1, maxWorlds: 2 },
      { executionSha: sha, ...fixture() },
    );
    if (result.counts.discards) {
      expect(result).toMatchObject({
        termination: "budget_exhausted",
        counts: { discards: 1, trials: 0 },
      });
      discarded = true;
    }
  }
  expect(discarded).toBe(true);
});
it("AC5: exact replay preserves source SHA and refuses invalid prerequisites or schema", async () => {
  const trace = smokeTrace(sha);
  const result = await runCampaign(
    {},
    { executionSha: "b".repeat(40), ...fixture(), replay: trace },
  );
  expect(result).toMatchObject({
    termination: "passed",
    sourceSha: sha,
    executionSha: "b".repeat(40),
    trace,
  });
  for (const input of [
    { ...trace, schemaVersion: 2 },
    { ...trace, steps: [] },
    { ...trace, steps: [trace.steps[1]] },
  ]) {
    const worldFixture = fixture();
    expect(
      (await runCampaign({}, { executionSha: sha, ...worldFixture, replay: input })).termination,
    ).toBe("invalid_trace");
    expect(worldFixture.counts().opened).toBe(0);
  }
  const empty = initialRecord(campaignConfig.parse({}), sha, fc.__version);
  expect(empty.trace).toBeNull();
  for (const poison of [
    { ...empty, credential: "secret" },
    { ...empty, fastCheckVersion: "https://secret.invalid" },
    { ...empty, trace: { ...trace, steps: [{ ...trace.steps[0], args: { token: "secret" } }] } },
    { ...empty, trace: { ...trace, steps: [] } },
  ])
    expect(() => serializeCampaign(poison)).toThrow();
  for (const invalid of [
    { trials: Infinity },
    { maxSteps: 101 },
    { maxWorlds: 201 },
    { maxDiscards: 1001 },
    { timeoutMs: 600001 },
    { cleanupMs: 30001 },
    { seed: 1.5 },
    { path: "credential" },
    { unknown: 1 },
  ])
    expect(() => campaignConfig.parse(invalid)).toThrow();
});
it("AC4/5: watchdog bounds stalled initialization and cleanup and keeps a safe initial checkpoint", async () => {
  const dir = directory(),
    stalled = join(dir, "stalled.ts"),
    cleaned = join(dir, "cleaned.ts"),
    output = join(dir, "result.json");
  writeFileSync(
    stalled,
    'process.on("SIGTERM",()=>{}); process.on("message",()=>{}); setInterval(()=>{},100);',
  );
  writeFileSync(cleaned, 'process.once("message",()=>process.exit(0));');
  const config = campaignConfig.parse({ timeoutMs: 200, cleanupMs: 500 });
  const started = performance.now();
  const record = await supervise(
    { config, executionSha: sha, output },
    { worker: stalled, cleanupWorker: stalled },
  );
  expect(performance.now() - started).toBeLessThan(5000);
  expect(record).toMatchObject({
    termination: "budget_exhausted",
    trace: null,
    counts: { worlds: 0 },
  });
  expect(campaignRecord.parse(JSON.parse(readFileSync(output, "utf8")))).toEqual(record);
  const controller = new AbortController();
  controller.abort();
  const aborted = await supervise(
    { config, executionSha: sha, output },
    { worker: stalled, cleanupWorker: cleaned, signal: controller.signal },
  );
  expect(aborted.termination).toBe("interrupted");
  expect(parseCli([]).config.seed).toBe(1849);
  expect(parseCli(["--output", output, "--seed", "5"]).config.seed).toBe(5);
  expect(() => parseCli(["--trials", "0"])).toThrow();
});

it("a campaign failure replays from its recorded seed/path and saved trace", async () => {
  const config = campaignConfig.parse({ seed: 1849 });
  const failing = () => fixture((s) => s.contract === "hidden-save");
  const result = await runCampaign(config, { executionSha: sha, ...failing() });
  const saved = campaignRecord.parse(JSON.parse(serializeCampaign(result)));
  expect(saved.config.seed).toBe(config.seed);
  expect(saved).toMatchObject({ termination: "contract_violation", finalReplay: "reproduced" });
  const seeded = await runCampaign(
    { ...saved.config, path: saved.path, commandPath: saved.commandPath },
    { executionSha: sha, ...failing() },
  );
  const output = join(directory(), "campaign-result.json");
  writeFileSync(output, serializeCampaign(saved));
  const parsed = parseCli(["--replay", output]);
  const exact = await runCampaign(parsed.config, {
    executionSha: sha,
    ...failing(),
    replay: parsed.replay,
  });
  for (const replay of [seeded, exact]) {
    expect(replay.termination).toBe("contract_violation");
    expect(replay.finding).toEqual(saved.finding);
    expect(replay.trace).toEqual(saved.trace);
  }
});

it("AC3/4: unresolved references and deadlines during shrink retain the last confirmed failure", async () => {
  for (const mode of ["reference", "deadline"] as const) {
    let found = false,
      time = 0;
    const worldFixture = fixture((s) => s.contract === "hidden-save");
    const result = await runCampaign(
      { seed: 1849, timeoutMs: 100 },
      {
        executionSha: sha,
        now: () => time,
        checkpoint: (r) => {
          found ||= r.finding !== null;
        },
        createWorld: async () => {
          const world = await worldFixture.createWorld();
          if (found) {
            if (mode === "deadline") time = 101;
            else world.driver.refs.delete("candidate");
          }
          return world;
        },
      },
    );
    expect(result.finding?.contract).toBe("hidden-save");
    expect(result.trace?.steps.at(-1)?.contract).toBe("hidden-save");
    expect(result.termination).not.toBe("passed");
    if (mode === "deadline") expect(result.shrink).toBe("interrupted");
  }
});
it("AC4: initialization and cleanup failures cannot erase a checkpointed contract finding", async () => {
  const failed = await runCampaign(
    {},
    {
      executionSha: sha,
      createWorld: async () => {
        throw new Error("private initialization");
      },
    },
  );
  expect(failed).toMatchObject({
    termination: "environment_error",
    trace: null,
    counts: { worlds: 1 },
  });
  const worldFixture = fixture((s) => s.contract === "hidden-save");
  let finding = false;
  const result = await runCampaign(
    { seed: 1849 },
    {
      executionSha: sha,
      checkpoint: (r) => {
        finding ||= r.finding !== null;
      },
      createWorld: async () => {
        const world = await worldFixture.createWorld();
        return {
          ...world,
          close: async () => {
            await world.close();
            if (finding) throw new Error("private cleanup");
          },
        };
      },
    },
  );
  expect(result).toMatchObject({
    termination: "environment_error",
    shrink: "interrupted",
    finding: { contract: "hidden-save" },
  });
  expect(result.trace).toEqual(result.originalTrace);
});

it("AC4/5: hard termination keeps the last finding and never fabricates an unsent trace", async () => {
  const trace = smokeTrace(sha);
  trace.steps = [
    {
      ...trace.steps[0]!,
      args: {
        actorPersonId: { $ref: "draft" },
        direction: "person_to_job",
        kind: "saved",
        jobId: { $ref: "job" },
      },
    },
  ];
  const invalid = await runCampaign({}, { executionSha: sha, ...fixture(), replay: trace });
  expect(invalid).toMatchObject({
    termination: "invalid_trace",
    trace: null,
    counts: { sentSteps: 0, completedChecks: 0 },
  });
  const dir = directory(),
    worker = join(dir, "checkpoint-worker.ts"),
    output = join(dir, "result.json");
  const config = campaignConfig.parse({ timeoutMs: 1500, cleanupMs: 500 });
  const record = initialRecord(config, sha, fc.__version);
  record.finding = { actor: "employer", tool: "list_job_interests", contract: "hidden-save" };
  record.trace = {
    ...smokeTrace(sha),
    steps: [smokeTrace(sha).steps[0]!, smokeTrace(sha).steps[2]!],
  };
  record.originalTrace = record.trace;
  record.shrink = "pending";
  // Long past: the carried-over cleanup time dwarfs the bound below however
  // soon the deadline fires, and without the carry-over only the cleanup run's
  // own few hundred milliseconds remain.
  record.cleanupStartedAtMs = Date.now() - 60_000;
  writeFileSync(
    worker,
    `import {writeFileSync} from 'node:fs';
    process.on('SIGTERM',()=>{});
    process.once('message', message => {
      if (message.cleanup) process.exit(0);
      writeFileSync(message.request.output, ${JSON.stringify(serializeCampaign(record))});
    }); setInterval(()=>{},100);`,
  );
  // The deadline fires once the worker's checkpoint — the one carrying the
  // finding — is on disk; a half-written file does not parse yet.
  const workerCheckpointed = () => {
    try {
      return campaignRecord.parse(JSON.parse(readFileSync(output, "utf8"))).finding !== null;
    } catch {
      return false;
    }
  };
  const stopped = await supervise(
    { config, executionSha: sha, output },
    { worker, timer: deadlineOnceReached(workerCheckpointed) },
  );
  expect(stopped.cleanupElapsedMs).toBeGreaterThan(1000);
  expect(stopped).toMatchObject({
    termination: "budget_exhausted",
    shrink: "interrupted",
    finalReplay: "unmeasured",
    finding: record.finding,
    trace: record.trace,
  });
});

it.skipIf(process.platform === "win32")(
  "AC4: the supervisor terminates its owned descendants as well as the worker",
  async () => {
    const dir = directory(),
      worker = join(dir, "descendant-worker.ts"),
      pidFile = join(dir, "child.pid");
    writeFileSync(
      worker,
      `import {spawn} from 'node:child_process'; import {writeFileSync} from 'node:fs';
    process.on('SIGTERM',()=>{}); process.once('message', message => {
      if(message.cleanup) process.exit(0);
      const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},100)"],{stdio:'inherit'});
      writeFileSync(${JSON.stringify(pidFile)},String(child.pid));
    }); setInterval(()=>{},100);`,
    );
    let pid: number | undefined;
    try {
      await supervise(
        {
          config: campaignConfig.parse({ timeoutMs: 1500, cleanupMs: 500 }),
          executionSha: sha,
          output: join(dir, "result.json"),
        },
        // The deadline fires once the worker has spawned its descendant and
        // written the pid (a just-created file may still be empty).
        {
          worker,
          timer: deadlineOnceReached(
            () => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "",
          ),
        },
      );
      pid = Number(readFileSync(pidFile, "utf8"));
      const { execFileSync } = await import("node:child_process");
      const alive = () => {
        try {
          return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          })
            .trim()
            .startsWith("Z");
        } catch {
          return false;
        }
      };
      // Allow the kernel to reap a just-killed child; zombies cannot retain DB or pipe handles.
      for (let i = 0; i < 20 && alive(); i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(alive()).toBe(false);
    } finally {
      if (pid)
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already reaped */
        }
    }
  },
);
