import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { Inventory } from "@matchwire/evals/quality-outcomes";
import {
  diagnosisResults,
  reserveDiagnosis,
  type DiagnosisCheckpoint,
  type DiagnosisStart,
} from "./testing/quality-diagnosis-checkpoint";
import { newDiagnosis } from "./testing/quality-diagnosis";
import { newQualityRecord } from "./testing/quality-record";

const MODULES = [
  "node:os",
  "node:child_process",
  "@matchwire/evals/quality-artifacts",
  "@matchwire/evals/quality-collection",
  "./testing/quality-daily",
  "./testing/quality-diagnosis-checkpoint",
  "./testing/quality-admission",
  "./testing/quality-revisions",
];
const sha = "a".repeat(40);
const source = {
  repo: "matchwire/matchwire",
  branch: "main",
  workflow: "harness-tests.yml",
  runId: 500,
  attempt: 1,
  jobId: 502,
  sha,
};
/** The fixture's time, and the stop signal the job would receive. */
type Clock = { advance: (ms: number) => void; stop: () => void };
type Replay = { budgetMs: number; reuseOnly: boolean; signal?: AbortSignal; existing?: unknown };

/** One daily record of two trials (run 499). */
function world() {
  const record = (seed: number) =>
    newQualityRecord({
      sourceSha: sha,
      executionSha: sha,
      fixture: {
        version: "party-world-1",
        variant: "new",
        seed,
        clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
      },
      run: { id: "trial", job: seed === 2 ? "ui" : "mcp", attempt: 1 },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "synthetic",
      untested: [],
    });
  const build = (runId: number, seeds: number[]) => {
    const admissions = seeds.map((seed) => {
      const digest = `sha256:${String(seed).repeat(64)}`;
      const evidence = { ...source, runId, jobId: runId * 10 + seed };
      const made = record(seed);
      return {
        record: made,
        occurrence: made.artifactId,
        origin: {
          kind: "github" as const,
          artifactId: runId * 10 + seed,
          source: evidence,
          digest,
        },
        evidence: { path: `${seed}.json`, digest },
      };
    });
    const { jobId: _job, ...inventorySource } = { ...source, runId };
    const inventory: Inventory = {
      version: 1,
      source: inventorySource,
      jobs: admissions.map((a) => a.origin.source.jobId),
      evidence: admissions.map((a) => ({
        id: a.origin.artifactId,
        digest: a.origin.digest,
        kind: "quality-evidence" as const,
        source: a.origin.source,
      })),
      trials: admissions.map((a) => ({
        occurrence: a.occurrence,
        digest: a.origin.digest,
        artifactId: a.origin.artifactId,
        jobId: a.origin.source.jobId,
      })),
    };
    return { inventory, admissions };
  };
  return { record: build(499, [1, 2]) };
}
type Admission = ReturnType<typeof world>["record"]["admissions"][number];

/** Runs the producer's run mode in process over one selection file and returns what it published. */
async function produce(options: {
  inventories: Inventory[];
  admissions: Admission[];
  checkpoint: DiagnosisCheckpoint;
  replay: (admission: Admission, replay: Replay, clock: Clock) => unknown;
  now: number;
}) {
  const owned = mkdtempSync(join(tmpdir(), "diagnosis-trials-test-"));
  let now = options.now;
  const stops: (() => void)[] = [];
  const clock: Clock = {
    advance: (ms) => {
      now += ms;
    },
    stop: () => stops.at(-1)?.(),
  };
  const native = () => ({
    id: 500,
    run_attempt: 1,
    path: ".github/workflows/harness-tests.yml",
    event: "schedule",
    head_branch: "main",
    head_sha: sha,
    status: "in_progress",
    conclusion: null,
    created_at: new Date(now).toISOString(),
    updated_at: new Date(now).toISOString(),
  });
  const replay = vi.fn((admission: Admission, replayOptions: Replay) =>
    options.replay(admission, replayOptions, clock),
  );
  const previous = { argv: process.argv, exitCode: process.exitCode };
  process.exitCode = undefined;
  vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
    if (event === "SIGTERM") stops.push(listener);
    return process;
  }) as typeof process.once);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const lines = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.doMock("node:os", () => ({ tmpdir: () => owned }));
  vi.doMock("node:child_process", async (original) => ({
    ...(await original<typeof import("node:child_process")>()),
    execFileSync: () => JSON.stringify(native()),
  }));
  vi.doMock("@matchwire/evals/quality-collection", async () => ({
    ...(await vi.importActual("@matchwire/evals/quality-collection")),
    dailyJobs: () => [
      { id: 503, name: "Quality diagnosis start" },
      { id: 504, name: "Quality diagnosis" },
    ],
  }));
  vi.doMock("./testing/quality-daily", () => ({
    collectDailyInventory: (
      _get: unknown,
      _download: unknown,
      evidence: Inventory["evidence"],
      _directory: unknown,
      originals?: Map<number, unknown>,
    ) => {
      for (const admission of options.admissions)
        originals?.set(admission.origin.artifactId, admission);
      return options.inventories.find((i) => i.evidence[0]?.id === evidence[0]?.id);
    },
  }));
  vi.doMock("./testing/quality-admission", async () => ({
    ...(await vi.importActual("./testing/quality-admission")),
    admitCollected: (_get: unknown, _download: unknown, receipt: { id: number }) =>
      options.admissions.find((a) => a.origin.artifactId === receipt.id),
  }));
  vi.doMock("./testing/quality-revisions", () => ({ diagnoseRevisions: replay }));
  try {
    const selectionFile = join(owned, "selection.json");
    writeFileSync(selectionFile, JSON.stringify(options.checkpoint));
    for (const [key, value] of Object.entries({
      GITHUB_RUN_ID: "500",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_REF_NAME: "main",
      GITHUB_SHA: sha,
      GITHUB_JOB: "quality-diagnosis",
      SELECTION_FILE: selectionFile,
      GITHUB_OUTPUT: join(owned, "output"),
    }))
      vi.stubEnv(key, value);
    process.argv = ["node", "producer", "run"];
    vi.resetModules();
    await import("./testing/quality-diagnosis-producer");
    const file = readFileSync(join(owned, "output"), "utf8")
      .split("\n")
      .find((line) => line.startsWith("file="))!
      .slice(5);
    const payload = JSON.parse(readFileSync(file, "utf8")).payload as DiagnosisCheckpoint;
    const summary = JSON.parse(
      lines.mock.calls.map(([line]) => String(line)).find((line) => line.includes('"starts"'))!,
    );
    return { payload, summary, replay, exitCode: process.exitCode ?? 0, now: () => now };
  } finally {
    process.argv = previous.argv;
    process.exitCode = previous.exitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
    for (const module of MODULES) vi.doUnmock(module);
    rmSync(owned, { recursive: true, force: true });
  }
}
/** The selection file of a step that selected both trials. */
function selectedBoth(now: number) {
  const { record } = world();
  const starts: DiagnosisStart[] = [];
  for (const trial of record.inventory.trials)
    starts.push(reserveDiagnosis(record.inventory, starts, true, now - 60000, trial.occurrence)!);
  const checkpoint: DiagnosisCheckpoint = {
    version: 1,
    kind: "diagnosis",
    starts,
    selected: record.inventory,
    result: null,
    pending: [],
    selectedOccurrences: record.inventory.trials.map((t) => t.occurrence),
    results: [],
  };
  const diagnosis = (admission: Admission) => ({
    ...newDiagnosis(admission, admission.evidence.path, false),
    classification: "no_violation" as const,
    recheck: "changed_evidence_or_revision" as const,
  });
  return { record, starts, checkpoint, diagnosis };
}

test("AC11: run diagnoses both trials one after the other inside the one 30 minutes and publishes both results", async () => {
  const now = Date.parse("2026-01-10T03:00:00Z");
  const { record, starts, checkpoint, diagnosis } = selectedBoth(now);
  const budgets: number[] = [];
  const { payload, summary, exitCode } = await produce({
    inventories: [record.inventory],
    admissions: record.admissions,
    checkpoint,
    replay: (admission, o, clock) => {
      budgets.push(o.budgetMs);
      expect(o.reuseOnly).toBe(false);
      clock.advance(200000);
      return { diagnosis: diagnosis(admission), reused: false };
    },
    now,
  });
  // The second trial gets what the first left of the shared window.
  expect(budgets).toEqual([1740000, 1540000]);
  expect(diagnosisResults(payload).map((r) => [r.start, r.diagnosis.occurrence, r.status])).toEqual(
    record.admissions.map((a, n) => [starts[n]!.identity, a.occurrence, "no_violation"]),
  );
  expect(payload.selectedOccurrences).toEqual(checkpoint.selectedOccurrences);
  expect(payload.starts.map((s) => s.consumedMs)).toEqual([460000, 460000]);
  expect(payload.pending).toEqual(["writer"]);
  expect(summary).toMatchObject({ selected: true, statuses: ["no_violation", "no_violation"] });
  expect(exitCode).toBe(0);
});

test("AC12: a trial whose diagnosis throws loses only its own result", async () => {
  const now = Date.parse("2026-01-10T03:00:00Z");
  const { record, checkpoint, diagnosis } = selectedBoth(now);
  const [one, two] = checkpoint.selectedOccurrences as [string, string];
  const failed = await produce({
    inventories: [record.inventory],
    admissions: record.admissions,
    checkpoint,
    replay: (admission, _o, clock) => {
      clock.advance(1000);
      if (admission.occurrence === one) throw new Error("replay broke");
      return { diagnosis: diagnosis(admission), reused: false };
    },
    now,
  });
  expect(failed.replay).toHaveBeenCalledTimes(2);
  expect(diagnosisResults(failed.payload).map((r) => r.diagnosis.occurrence)).toEqual([two]);
  expect(failed.payload.selectedOccurrences).toEqual([one, two]);
  expect(failed.payload.starts.map((s) => s.consumedMs)).toEqual([62000, 62000]);
  expect(failed.payload.pending).toEqual(["writer", "incomplete"]);
  expect(failed.summary.statuses).toEqual([null, "no_violation"]);
  expect(failed.exitCode).toBe(1);
});

test("AC13: a stop during the first trial publishes its deadline result and starts no second trial", async () => {
  const now = Date.parse("2026-01-10T03:00:00Z");
  const { record, checkpoint, diagnosis } = selectedBoth(now);
  const [one, two] = checkpoint.selectedOccurrences as [string, string];
  const { payload, replay, summary, exitCode } = await produce({
    inventories: [record.inventory],
    admissions: record.admissions,
    checkpoint,
    replay: (admission, o, clock) => {
      clock.advance(5000);
      clock.stop();
      expect(o.signal?.aborted).toBe(true);
      return {
        diagnosis: { ...diagnosis(admission), classification: "pending", pending: "deadline" },
        reused: false,
      };
    },
    now,
  });
  expect(replay).toHaveBeenCalledOnce();
  expect(
    diagnosisResults(payload).map((r) => [r.diagnosis.occurrence, r.diagnosis.pending]),
  ).toEqual([[one, "deadline"]]);
  expect(payload.selectedOccurrences).toEqual([one, two]);
  expect(payload.starts.map((s) => s.consumedMs)).toEqual([65000, 65000]);
  expect(payload.pending).toEqual(["writer", "deadline"]);
  expect(summary.statuses).toEqual(["pending", null]);
  expect(exitCode).toBe(0);
});
