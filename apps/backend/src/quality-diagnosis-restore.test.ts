import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { hash, artifactName, type ArtifactReceipt } from "@matchwire/evals/quality-artifacts";
import {
  diagnosisResults,
  readDiagnosisCheckpoint,
  reserveDiagnosis,
  selectDiagnosis,
  selectedTrials,
  type DiagnosisCheckpoint,
} from "./testing/quality-diagnosis-checkpoint";
import { finishDiagnosis, newDiagnosis } from "./testing/quality-diagnosis";
import { newQualityRecord } from "./testing/quality-record";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const source = {
    repo: "matchwire/matchwire",
    branch: "main",
    workflow: "harness-tests.yml",
    runId: 1,
    attempt: 1,
    jobId: 1,
    sha: "a".repeat(40),
  };
  const record = newQualityRecord({
    sourceSha: source.sha,
    executionSha: source.sha,
    fixture: {
      version: "party-world-1",
      variant: "new",
      seed: 1,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", job: "mcp", attempt: 1 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "synthetic",
    untested: [],
  });
  const digest = hash(Buffer.from("original"));
  const evidence: ArtifactReceipt = { id: 1, digest, source, kind: "quality-evidence" };
  const inventory = {
    version: 1 as const,
    source: {
      repo: source.repo,
      branch: source.branch,
      workflow: source.workflow,
      runId: 1,
      attempt: 1,
      sha: source.sha,
    },
    jobs: [1],
    evidence: [evidence],
    trials: [{ occurrence: record.artifactId, digest, artifactId: 1, jobId: 1 }],
  };
  const start = reserveDiagnosis(inventory, [], true)!;
  const diagnosis = finishDiagnosis(
    newDiagnosis(
      {
        record,
        occurrence: record.artifactId,
        origin: { kind: "github", artifactId: 1, source, digest },
        evidence: { path: "input.json", digest },
      },
      "input.json",
      false,
    ),
  );
  const payload: DiagnosisCheckpoint = {
    version: 1,
    kind: "diagnosis",
    starts: [start],
    selected: inventory,
    result: {
      start: start.identity,
      inventory,
      diagnosis,
      finding: null,
      status: "pending",
      usage: "unknown",
    },
    pending: ["writer"],
  };
  const producer = { ...source, runId: 2, jobId: 2 };
  const root = mkdtempSync(join(tmpdir(), "diagnosis-restore-"));
  roots.push(root);
  const acquire = (
    value: unknown = payload,
    mutation?: "digest" | "missing" | "expired" | "partial" | "source",
  ) => {
    const body = Buffer.from(
      JSON.stringify({ version: 1, kind: "quality-checkpoint", source: producer, payload: value }),
    );
    const receipt: ArtifactReceipt = {
      id: 2,
      digest: hash(body),
      source: producer,
      kind: "quality-checkpoint",
    };
    const now = new Date().toISOString();
    const artifact = {
      id: 2,
      name: artifactName(receipt.kind, producer),
      size_in_bytes: body.length,
      expired: mutation === "expired",
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      digest: receipt.digest,
      workflow_run: {
        id: 2,
        head_sha: producer.sha,
        head_branch: "main",
        repository_id: 1,
        head_repository_id: 1,
      },
    };
    const get = (path: string) => {
      if (path.endsWith("matchwire/matchwire")) return { id: 1 };
      if (path.includes("/artifacts?"))
        return {
          total_count: mutation === "partial" ? 2 : mutation === "missing" ? 0 : 1,
          artifacts: mutation === "missing" || path.includes("page=2") ? [] : [artifact],
        };
      if (path.includes("/jobs?"))
        return {
          total_count: 1,
          jobs: [
            {
              id: 2,
              run_id: 2,
              run_attempt: 1,
              name: "Quality diagnosis",
              status: "completed",
              conclusion: "success",
              steps: [],
            },
          ],
        };
      return {
        id: 2,
        run_attempt: 1,
        path: ".github/workflows/harness-tests.yml",
        event: "workflow_dispatch",
        head_branch: "main",
        head_sha: mutation === "source" ? "b".repeat(40) : producer.sha,
        status: "completed",
        conclusion: "success",
        created_at: now,
        updated_at: now,
      };
    };
    return readDiagnosisCheckpoint(
      get,
      () => (mutation === "digest" ? Buffer.from("corrupt") : body),
      receipt,
      join(root, String(Math.random())),
    );
  };
  return { payload, acquire };
}
test("D2/D5: only retrieved complete authenticated checkpoint bytes restore consumed starts", () => {
  const { payload, acquire } = fixture();
  payload.starts[0]!.consumedMs = 1234;
  expect(acquire()).toEqual(payload);
  for (const mutation of ["digest", "missing", "expired", "partial", "source"] as const)
    expect(() => acquire(payload, mutation)).toThrow();
});
test("D5: altered occurrence, digest, source/main SHA and inventory cannot be restored", () => {
  const { payload, acquire } = fixture();
  const variants = [
    (p: DiagnosisCheckpoint) => {
      p.result!.diagnosis.original.digest = `sha256:${"c".repeat(64)}`;
    },
    (p: DiagnosisCheckpoint) => {
      p.result!.diagnosis.sourceSha = "c".repeat(40);
    },
    (p: DiagnosisCheckpoint) => {
      p.result!.diagnosis.occurrence = "00000000-0000-4000-8000-000000000000";
    },
    (p: DiagnosisCheckpoint) => {
      p.result!.inventory.source.runId = 9;
    },
    (p: DiagnosisCheckpoint) => {
      p.result!.diagnosis.attempts.push({
        revision: "main",
        result: {
          sha: "c".repeat(40),
          status: "passed",
          completedChecks: 1,
          violations: [],
          usage: { kind: "unknown" },
        },
      });
    },
  ];
  for (const mutate of variants) {
    const changed = structuredClone(payload);
    mutate(changed);
    expect(() => acquire(changed)).toThrow();
  }
  expect(acquire().pending).toEqual(["writer"]);
});

test.each(["untested", "quota", "model_misuse"] as const)(
  "D3/D5: restore a legitimate %s result without changing its classification",
  (status) => {
    const { payload, acquire } = fixture();
    const diagnosis = payload.result!.diagnosis;
    diagnosis.pending = "none";
    diagnosis.mainSha = diagnosis.sourceSha;
    diagnosis.resolvedMainSha = diagnosis.sourceSha;
    diagnosis.attempts = (["source", "main"] as const).map((revision) => ({
      revision,
      result: {
        sha: diagnosis.sourceSha,
        status,
        completedChecks: 0,
        violations: [],
        usage: { kind: "unknown" },
      },
    }));
    payload.result!.diagnosis = finishDiagnosis(diagnosis);
    expect(payload.result!.diagnosis.classification).toBe(status);
    expect(acquire().result!.diagnosis).toEqual(payload.result!.diagnosis);
  },
);

/** One record of two trials, both selected, both answered by one checkpoint. */
function listed() {
  const { payload: single, acquire } = fixture();
  const first = single.result!,
    source = { ...first.inventory.evidence[0]!.source, jobId: 3 };
  const record = newQualityRecord({
    sourceSha: source.sha,
    executionSha: source.sha,
    fixture: {
      version: "party-world-1",
      variant: "new",
      seed: 2,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", job: "ui", attempt: 1 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "synthetic",
    untested: [],
  });
  const digest = hash(Buffer.from("second original"));
  const inventory = {
    ...first.inventory,
    jobs: [1, 3],
    evidence: [
      ...first.inventory.evidence,
      { id: 3, digest, source, kind: "quality-evidence" as const },
    ],
    trials: [
      ...first.inventory.trials,
      { occurrence: record.artifactId, digest, artifactId: 3, jobId: 3 },
    ],
  };
  const [one, two] = inventory.trials.map((trial) => trial.occurrence) as [string, string];
  const starts = [reserveDiagnosis(inventory, [], true, Date.now(), one)!];
  starts.push(reserveDiagnosis(inventory, starts, true, Date.now(), two)!);
  const diagnosis = finishDiagnosis(
    newDiagnosis(
      {
        record,
        occurrence: two,
        origin: { kind: "github", artifactId: 3, source, digest },
        evidence: { path: "second.json", digest },
      },
      "second.json",
      false,
    ),
  );
  const payload: DiagnosisCheckpoint = { ...single, starts };
  // Written the way the producer writes it, so the reader is held to the writer's form.
  selectDiagnosis(
    payload,
    inventory,
    [one, two],
    [
      { ...first, start: starts[0]!.identity, inventory },
      { ...first, start: starts[1]!.identity, inventory, diagnosis },
    ],
  );
  expect(payload.selectedOccurrences).toEqual([one, two]);
  return { payload, acquire, single };
}
test("one checkpoint restores both selected trials and both results", () => {
  const { payload, acquire } = listed();
  const restored = acquire(payload);
  expect(restored).toEqual(payload);
  expect(selectedTrials(restored)).toEqual(payload.selected!.trials);
  expect(diagnosisResults(restored).map((r) => r.diagnosis.occurrence)).toEqual(
    payload.selectedOccurrences,
  );
  // One of two selected trials answered: the other stays selected without a result.
  const partial = { ...payload, results: [payload.results![1]!] };
  expect(diagnosisResults(acquire(partial))).toEqual(partial.results);
  expect(diagnosisResults(acquire({ ...payload, results: [] }))).toEqual([]);
  // The producer writes one selected trial in the single form; a list of one reads the same.
  const alone = acquire({ ...partial, selectedOccurrences: [payload.selectedOccurrences![1]] });
  expect(selectedTrials(alone)).toEqual([payload.selected!.trials[1]]);
  const written = structuredClone(alone);
  selectDiagnosis(written, alone.selected, alone.selectedOccurrences, alone.results);
  expect(written.selectedOccurrences).toBeUndefined();
  expect(selectedTrials(acquire(written))).toEqual(selectedTrials(alone));
  expect(diagnosisResults(acquire(written))).toEqual(diagnosisResults(alone));
});
test("the single form reads as one selected trial and one result", () => {
  const { payload, acquire } = fixture();
  const restored = acquire();
  expect(selectedTrials(restored)).toEqual(payload.selected!.trials);
  expect(diagnosisResults(restored)).toEqual([payload.result]);
  const empty = acquire({ ...payload, selected: null, result: null });
  expect(selectedTrials(empty)).toEqual([]);
  expect(diagnosisResults(empty)).toEqual([]);
});
test("a result outside the selection, a repeated trial, a start that is not the trial's and a mixed form are refused", () => {
  const { payload, acquire, single } = listed();
  const [first, second] = payload.results as [
    NonNullable<DiagnosisCheckpoint["result"]>,
    NonNullable<DiagnosisCheckpoint["result"]>,
  ];
  const [one, two] = payload.selectedOccurrences as [string, string];
  const variants: [string, Partial<DiagnosisCheckpoint>][] = [
    // The second trial is answered but was not selected.
    ["diagnosis-binding", { selectedOccurrences: [one] }],
    ["diagnosis-binding", { results: [first, first] }],
    ["selected-start-mismatch", { selectedOccurrences: [one, one] }],
    // The second result claims the first trial's start.
    ["diagnosis-binding", { results: [first, { ...second, start: first.start }] }],
    // A selected trial that holds no start.
    ["selected-start-mismatch", { starts: [payload.starts[0]!], results: [first] }],
    // A result bound to another record than the selected one.
    ["diagnosis-binding", { results: [single.result!] }],
    [
      "daily-trial-selection",
      { selectedOccurrences: [one, "00000000-0000-4000-8000-000000000000"] },
    ],
    // The two forms never meet in one checkpoint.
    ["selected-start-mismatch", { selectedOccurrence: two }],
    ["selected-start-mismatch", { result: first }],
    ["selected-start-mismatch", { results: undefined }],
    ["selected-start-mismatch", { selectedOccurrences: undefined }],
    ["selected-start-mismatch", { selected: null }],
  ];
  for (const [reason, change] of variants)
    expect(() => acquire(JSON.parse(JSON.stringify({ ...payload, ...change }))), reason).toThrow(
      reason,
    );
  expect(acquire(payload)).toEqual(payload);
});
