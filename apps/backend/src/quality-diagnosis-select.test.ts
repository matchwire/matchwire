import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ArtifactReceipt } from "@matchwire/evals/quality-artifacts";
import type { Inventory } from "@matchwire/evals/quality-outcomes";
import { finishDiagnosis } from "./testing/quality-diagnosis";
import type { diagnoseRevisions } from "./testing/quality-revisions";
import {
  DAY_MS,
  dailyGithub,
  diagnosisDocument,
  inventoryOf,
  original,
  producers,
  settledTrial,
  writerDocument,
} from "./testing/quality-daily-github-fixture";
import type { DiagnosisCheckpoint } from "./testing/quality-diagnosis-checkpoint";

// What the CLI imports, loaded in the collect phase (ADR-0178). Evaluating the CLI runs it.
await Promise.all([
  import("./testing/quality-daily-records"),
  import("./testing/quality-revisions"),
]);

// Noon in Tokyo: an hour either way stays on the same JST day.
const NOW = Date.parse("2026-12-20T03:00:00Z");
const TODAY = "2026-12-20";
const HOUR_MS = 3600_000;
let directory: string;
let github: ReturnType<typeof dailyGithub>;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "diagnosis-select-"));
  github = dailyGithub(NOW);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

type Check = Awaited<ReturnType<typeof diagnoseRevisions>>;
/** How current main answers a diagnosis that is already settled. */
const compared =
  (reused: boolean, resolvedMainSha: string | null = "d".repeat(40)) =>
  (existing: Check["diagnosis"]) =>
    ({
      diagnosis: { ...existing, resolvedMainSha, pending: reused ? "none" : "revision" },
      reused,
      path: null,
    }) as Check;

/** Runs the step in process: its exit code, its summary line and the file it handed on. */
async function select(
  reuse: (existing: Check["diagnosis"]) => Check = compared(true),
  ref = "main",
) {
  const output = join(directory, `output-${github.requests.length}`);
  const lines = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(Date, "now").mockImplementation(() => github.clock.now);
  vi.doMock("./testing/quality-collection-transport", () => ({
    collectionTransport: () => github.transport(),
  }));
  vi.doMock("./testing/quality-revisions", () => ({
    diagnoseRevisions: async (_original: unknown, options: { existing: Check["diagnosis"] }) =>
      reuse(options.existing),
  }));
  for (const [key, value] of Object.entries({
    GITHUB_REF_NAME: ref,
    GITHUB_RUN_ID: "90",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_OUTPUT: output,
  }))
    vi.stubEnv(key, value);
  const exitCode = process.exitCode;
  process.exitCode = 0;
  try {
    vi.resetModules();
    await import("./testing/quality-diagnosis-select");
    const printed = lines.mock.calls.map(([line]) => JSON.parse(String(line)));
    const summary = printed.find((line) => "selected" in line || line.state === "failed");
    let payload: DiagnosisCheckpoint | undefined;
    if (summary.state !== "failed")
      payload = JSON.parse(readFileSync(readFileSync(output, "utf8").trim().slice(5), "utf8"));
    return { exitCode: process.exitCode, summary, payload };
  } finally {
    process.exitCode = exitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.doUnmock("./testing/quality-collection-transport");
    vi.doUnmock("./testing/quality-revisions");
    vi.resetModules();
  }
}
const occurrencesOf = (inventory: Inventory) => inventory.trials.map((t) => t.occurrence);
/** A day whose explorations published; the record a later run can pick up. */
const daily = (runId: number, at: number, payload?: unknown) =>
  inventoryOf(github, github.attempt(runId, at, producers(payload)));
/** A later run that diagnosed both trials of a record, and how its writer ended. */
const diagnosed = (runId: number, at: number, inventory: Inventory, writer: object = {}) => {
  const trials = [0, 1].map((index) => settledTrial(inventory, index, at));
  const receipts = github.attempt(runId, at, [
    { name: "Quality diagnosis", payload: diagnosisDocument(inventory, trials) },
    { name: "Quality writer", conclusion: "failure", ...writer },
  ]);
  return { trials, writer: receipts["Quality writer"] as ArtifactReceipt };
};

test("a record whose diagnosis job died three days ago is selected before today's, with starts of today", async () => {
  const stopped = daily(11, NOW - 3 * DAY_MS);
  github.attempt(12, NOW - 2 * DAY_MS, [{ name: "Quality diagnosis", conclusion: "cancelled" }]);
  daily(90, NOW - HOUR_MS);
  const { exitCode, summary, payload } = await select();
  expect(payload).toMatchObject({
    selected: stopped,
    selectedOccurrences: occurrencesOf(stopped),
    results: [],
    restore: null,
  });
  expect(payload!.starts.map((s) => [s.occurrence, s.day, s.startedAt])).toEqual(
    occurrencesOf(stopped).map((o) => [o, TODAY, new Date(github.clock.now).toISOString()]),
  );
  expect(summary).toMatchObject({ selected: { runId: 11, attempt: 1, trials: 2 }, refused: [] });
  expect(exitCode).toBe(0);
});

test.each([
  ["moved", false],
  ["stands", true],
] as const)(
  "a record whose writer died after a settled diagnosis is handed on while main %s",
  async (_main, stands) => {
    const stopped = daily(11, NOW - 3 * DAY_MS);
    const { trials } = diagnosed(12, NOW - 3 * DAY_MS + HOUR_MS, stopped);
    const { exitCode, payload } = await select(compared(stands));
    expect(payload!.selected).toEqual(stopped);
    if (stands) {
      // Republished with the start that paid for it: nothing is taken from today.
      expect(payload!.starts).toEqual(trials.map(({ start }) => start));
      expect(payload!.results).toMatchObject(
        trials.map(({ start }) => ({ start: start.identity, status: "reused" })),
      );
    } else {
      expect(payload!.results).toEqual([]);
      expect(payload!.starts.map((s) => [s.occurrence, s.day])).toEqual(
        occurrencesOf(stopped).map((o) => [o, TODAY]),
      );
    }
    expect(exitCode).toBe(0);
  },
);

test("a record whose writer failed goes behind the others, and comes back without what is settled", async () => {
  const failed = daily(13, NOW - 4 * DAY_MS);
  const { start } = settledTrial(failed, 0, NOW - DAY_MS);
  const sha = "c".repeat(40);
  const outcome = {
    occurrence: start.occurrence,
    digest: start.digest,
    classification: "no_violation",
    sourceSha: failed.source.sha,
    mainSha: sha,
    replays: [1, 2].map(() => ({ sha, completedChecks: 1, violations: 0, status: "passed" })),
    disposition: "no_violation",
    owner: null,
  };
  const { writer } = diagnosed(14, NOW - DAY_MS, failed, {
    payload: writerDocument(failed, "pending", [outcome]),
  });
  const behind = await select();
  expect(behind.payload).toMatchObject({
    selected: failed,
    selectedOccurrence: failed.trials[1]!.occurrence,
    restore: writer,
  });
  daily(15, NOW - 2 * DAY_MS);
  expect((await select()).summary.selected.runId).toBe(15);
});

test("a record that needs more starts than the day has left waits by name, and a smaller one goes", async () => {
  daily(21, NOW - 3 * DAY_MS);
  const small = daily(22, NOW - 2 * DAY_MS);
  // Two of today's three starts went to another record.
  const other = daily(20, NOW - 2 * HOUR_MS);
  diagnosed(23, NOW - 2 * HOUR_MS, other, { payload: writerDocument(other, "complete") });
  const alone = await select();
  expect(alone.payload).toMatchObject({ selected: null, pending: ["no-admitted-candidate"] });
  expect(alone.summary).toMatchObject({
    selected: null,
    today: { starts: 2, state: "known" },
    waiting: [
      { runId: 21, attempt: 1 },
      { runId: 22, attempt: 1 },
    ],
  });
  expect(alone.exitCode).toBe(0);
  // One of the second record's trials still holds, so one start is enough for it.
  const at = NOW - DAY_MS;
  github.attempt(24, at, [
    {
      name: "Quality diagnosis",
      payload: diagnosisDocument(small, [settledTrial(small, 0, at)]),
    },
  ]);
  const { summary, payload } = await select();
  expect(summary).toMatchObject({ selected: { runId: 22 }, waiting: [{ runId: 21, attempt: 1 }] });
  expect(payload!.starts.map((s) => s.day)).toEqual(["2026-12-19", TODAY]);
});

test("a diagnosis job of today that ended without a document has spent the day", async () => {
  daily(31, NOW - DAY_MS);
  github.attempt(32, NOW - 2 * HOUR_MS, [{ name: "Quality diagnosis", conclusion: "cancelled" }]);
  const { exitCode, summary, payload } = await select();
  expect(payload!.selected).toBeNull();
  expect(summary).toMatchObject({
    today: { state: "spent" },
    waiting: [{ runId: 31, attempt: 1 }],
  });
  expect(exitCode).toBe(0);
});

test("an unreadable document that passes over no living record is named and stays green", async () => {
  const finished = daily(31, NOW - 4 * DAY_MS);
  diagnosed(32, NOW - 3 * DAY_MS, finished, {
    conclusion: "success",
    payload: writerDocument(finished, "complete"),
  });
  github.attempt(33, NOW - 2 * DAY_MS, [{ name: "Quality diagnosis", payload: {} }]);
  const { exitCode, summary } = await select();
  expect(summary).toMatchObject({ selected: null, refused: [], unreadable: [{ runId: 33 }] });
  expect(exitCode).toBe(0);
});

test.each([
  ["", 0],
  [", also when the limit ends the read", 4000],
])(
  "a document of today that could not be read is red for the waiting record%s",
  async (_name, perRequest) => {
    github.attempt(34, NOW - 2 * HOUR_MS, [{ name: "Quality diagnosis", payload: {} }]);
    for (const runId of [35, 36, 37]) daily(runId, NOW - HOUR_MS);
    github.clock.perRequest = perRequest;
    const { exitCode, summary, payload } = await select();
    expect(payload).toMatchObject({ selected: null, starts: [] });
    expect(summary.bound).toBe(perRequest ? "deadline" : undefined);
    expect(summary.waiting[0]).toMatchObject({ runId: 35, attempt: 1 });
    expect(summary).toMatchObject({
      today: { state: "unread" },
      refused: [],
      unreadable: [{ runId: 34, job: "Quality diagnosis" }],
    });
    expect(exitCode).toBe(1);
  },
);

test("a bug whose cause was not confirmed is not republished and takes a new start", async () => {
  const found = daily(36, NOW - 3 * DAY_MS);
  const at = NOW - 2 * DAY_MS;
  const trials = [0, 1].map((index) => settledTrial(found, index, at));
  const { diagnosis } = trials[0]!.result;
  for (const { result } of diagnosis.attempts)
    Object.assign(result, {
      status: "violation",
      violations: [{ operation: 0, contract: "job-owned" }],
    });
  expect(finishDiagnosis(diagnosis).classification).toBe("bug");
  github.attempt(37, at, [
    { name: "Quality diagnosis", payload: diagnosisDocument(found, trials) },
  ]);
  const { payload } = await select();
  expect(payload!.starts.map((s) => s.day)).toEqual([TODAY, trials[1]!.start.day]);
});

test("a run on another branch is red before it reads anything", async () => {
  const { exitCode, summary } = await select(undefined, "next");
  expect(summary).toEqual({ state: "failed", stage: "environment", reason: "branch-not-main" });
  expect(github.requests).toEqual([]);
  expect(exitCode).toBe(1);
});

test("a record no replay can settle is named with its reason and not selected", async () => {
  const unfinished = original((record) => {
    record.operations.push({
      action: {
        actor: "C1",
        tool: "list_conversations",
        args: { personId: null },
        bindings: [{ path: ["personId"], ref: { name: "C1", kind: "actor" } }],
        captures: [],
        checks: [],
        expect: "success",
      },
      state: "sent",
      replayable: true,
      missing: "none",
      observation: null,
      checks: [],
    });
  });
  daily(33, NOW - DAY_MS, unfinished);
  const { exitCode, summary, payload } = await select();
  expect(payload!.selected).toBeNull();
  expect(summary.unreplayable).toMatchObject([
    { runId: 33, reason: "operation-unobserved" },
    { runId: 33, reason: "operation-unobserved" },
  ]);
  expect(exitCode).toBe(0);
});

test("at the bound the step is green, names what it left and takes no start; the next run goes on", async () => {
  daily(41, NOW - DAY_MS);
  github.clock.perRequest = 50_000;
  const stopped = await select();
  expect(stopped.payload).toMatchObject({ selected: null, starts: [] });
  expect(stopped.summary).toMatchObject({
    bound: "deadline",
    today: { state: "bound" },
    unread: [{ runId: 41, attempt: 1 }],
  });
  expect(stopped.exitCode).toBe(0);
  github.clock.perRequest = 0;
  expect((await select()).summary.selected.runId).toBe(41);
});

test("a living record that could not be read makes the step red, and the one beside it is handed on", async () => {
  const lost = github.attempt(51, NOW - 2 * DAY_MS, producers());
  daily(52, NOW - DAY_MS);
  github.bodies.set(lost["Quality daily UI"]!.id, Buffer.from("{}"));
  const { exitCode, summary, payload } = await select();
  expect(summary.refused).toMatchObject([{ runId: 51, attempt: 1, job: "evidence" }]);
  expect(payload!.selected!.source.runId).toBe(52);
  expect(exitCode).toBe(1);
});

test.each([
  ["read", () => github.faults.set("/workflows/harness-tests.yml/runs", 403), compared(true)],
  ["selection", () => undefined, compared(false, null)],
  [
    "selection",
    () => undefined,
    () => {
      throw new Error("fatal: https://example.test/secret");
    },
  ],
])(
  "a failure in the %s is red, names its stage and hands nothing on",
  async (stage, plant, reuse) => {
    const stopped = daily(61, NOW - 2 * DAY_MS);
    diagnosed(62, NOW - DAY_MS, stopped);
    plant();
    const { exitCode, summary, payload } = await select(reuse);
    expect(summary).toEqual({
      state: "failed",
      stage,
      reason: expect.stringMatching(/^(listing-incomplete|reuse-check-failed|read-failed)$/),
    });
    expect(payload).toBeUndefined();
    expect(exitCode).toBe(1);
  },
);
