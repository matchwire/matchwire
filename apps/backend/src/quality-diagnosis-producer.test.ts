import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { reserveDiagnosis, remainingDiagnosis } from "./testing/quality-diagnosis-checkpoint";
import { newQualityRecord } from "./testing/quality-record";
import { newDiagnosis, finishDiagnosis } from "./testing/quality-diagnosis";

test("D2 producer preserves bounded reservations and authenticated history across recovery: expired-during-admission", async () => {
  const owned = mkdtempSync(join(tmpdir(), "diagnosis-producer-test-"));
  const source = {
    repo: "matchwire/matchwire",
    branch: "main",
    workflow: "harness-tests.yml",
    runId: 500,
    attempt: 1,
    jobId: 502,
    sha: "a".repeat(40),
  };
  const digest = `sha256:${"b".repeat(64)}`;
  const evidenceSource = { ...source, runId: 499, jobId: 499 };
  const { jobId, ...inventorySource } = evidenceSource;
  const anchor = new Date().toISOString();
  const record = newQualityRecord({
    sourceSha: source.sha,
    executionSha: source.sha,
    fixture: {
      version: "party-world-1",
      variant: "new",
      seed: 1,
      clock: { kind: "relative", anchor, offsetMs: 0 },
    },
    run: { id: "trial", job: "mcp", attempt: 1 },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "synthetic",
    untested: [],
  });
  const inventory = {
    version: 1 as const,
    source: inventorySource,
    jobs: [jobId],
    evidence: [
      {
        id: 499,
        digest,
        kind: "quality-evidence" as const,
        source: evidenceSource,
      },
    ],
    trials: [{ occurrence: record.artifactId, digest, artifactId: 499, jobId }],
  };
  let now = Date.parse(anchor);
  // One minute of the 30 is left when the run starts; the admission spends two.
  const start = reserveDiagnosis(inventory, [], true, now - 1740000, record.artifactId)!;
  const admission = {
    record,
    occurrence: record.artifactId,
    origin: {
      kind: "github" as const,
      artifactId: 499,
      source: evidenceSource,
      digest,
    },
    evidence: { path: "input.json", digest },
  };
  const checkpoint = {
    version: 1,
    kind: "diagnosis",
    starts: [start],
    selected: inventory,
    result: null,
    pending: [],
  };
  const selectionFile = join(owned, "selection.json");
  writeFileSync(selectionFile, JSON.stringify(checkpoint));
  const previousArgv = process.argv;
  const replay = vi.fn((_admission: unknown, options: { budgetMs: number; reuseOnly: boolean }) => {
    expect(remainingDiagnosis(start, now)).toBe(0);
    expect(options).toMatchObject({ budgetMs: 30000, reuseOnly: true });
    return {
      diagnosis: finishDiagnosis(newDiagnosis(admission, "input.json", false)),
      reused: false,
    };
  });
  const previousExitCode = process.exitCode;
  vi.doMock("node:child_process", async (original) => ({
    ...(await original<typeof import("node:child_process")>()),
    execFileSync: () => "{}",
  }));
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.doMock("node:os", () => ({ tmpdir: () => owned }));
  vi.doMock("@matchwire/evals/quality-collection", async () => ({
    ...(await vi.importActual("@matchwire/evals/quality-collection")),
    dailyJobs: () => [
      { id: 503, name: "Quality diagnosis start" },
      { id: 504, name: "Quality diagnosis" },
    ],
  }));
  vi.doMock("./testing/quality-daily", () => ({
    collectDailyInventory: () => inventory,
  }));
  vi.doMock("./testing/quality-admission", async () => ({
    ...(await vi.importActual("./testing/quality-admission")),
    admitCollected: () => {
      now += 120000;
      return admission;
    },
  }));
  vi.doMock("./testing/quality-revisions", () => ({
    diagnoseRevisions: replay,
  }));
  try {
    for (const [key, value] of Object.entries({
      GITHUB_RUN_ID: "500",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_REF_NAME: "main",
      GITHUB_SHA: source.sha,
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
    expect(JSON.parse(readFileSync(file, "utf8")).payload.starts).toHaveLength(1);
    expect(replay).toHaveBeenCalledOnce();
  } finally {
    process.argv = previousArgv;
    process.exitCode = previousExitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
    for (const module of [
      "node:os",
      "node:child_process",
      "@matchwire/evals/quality-collection",
      "./testing/quality-daily",
      "./testing/quality-admission",
      "./testing/quality-revisions",
    ])
      vi.doUnmock(module);
    rmSync(owned, { recursive: true, force: true });
  }
});
